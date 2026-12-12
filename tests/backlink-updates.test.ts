jest.mock('obsidian');
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import ProgressTrackerLablePlugin from '../main';
import { App, MarkdownView, PluginManifest, TFile } from 'obsidian';
import { Vault } from './__mocks__/obsidian';

describe('backlink updates', () => {
  let root: string;
  let vault: Vault;
  let plugin: any;
  let links: Record<string, Record<string, number>>;
  let leaves: any[];

  function write(name: string, content: string): TFile {
    fs.writeFileSync(path.join(root, name), content);
    return Object.assign(Object.create(TFile.prototype), { path: name });
  }

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'progress-backlinks-'));
    vault = new Vault(root);
    links = {};
    leaves = [];
    const app = {
      vault,
      workspace: { getLeavesOfType: () => leaves },
      metadataCache: {
        resolvedLinks: links,
        getFirstLinkpathDest: (link: string) => {
          const filePath = link.endsWith('.md') ? link : `${link}.md`;
          return vault.getAbstractFileByPath(filePath);
        },
      },
    } as unknown as App;
    plugin = new ProgressTrackerLablePlugin(app, {} as PluginManifest);
    plugin.settings = {
      ignoreTag: 'ignoretasktree',
      autoPropagateTaskStates: true,
    };
    const modify = vault.modify.bind(vault);
    jest.spyOn(vault, 'modify').mockImplementation(async (file, content) => {
      await modify(file, content);
      await plugin.handleFileModify(file);
    });
  });

  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  test('updates only dependent branches and refreshes ordinary backlinks', async () => {
    const changed = write('changed.md', '- [ ] child');
    write('parent.md', '- [x] [[changed]]');
    write('list.md', '- [[changed]]');
    write('grandparent.md', '- [x] [[list]]');
    write('ordinary.md', 'See [[changed]]');
    write('unrelated.md', '- [x] [[ordinary]]');
    links['parent.md'] = { 'changed.md': 1 };
    links['list.md'] = { 'changed.md': 1 };
    links['grandparent.md'] = { 'list.md': 1 };
    links['ordinary.md'] = { 'changed.md': 1 };
    links['unrelated.md'] = { 'ordinary.md': 1 };
    const rerender = jest.fn();
    const view = Object.create(MarkdownView.prototype);
    view.file = { path: 'ordinary.md' };
    view.previewMode = { rerender };
    leaves.push({ view });
    const read = jest.spyOn(vault, 'read');

    await plugin.handleFileModify(changed);

    expect(fs.readFileSync(path.join(root, 'parent.md'), 'utf8')).toBe('- [ ] [[changed]]');
    expect(fs.readFileSync(path.join(root, 'grandparent.md'), 'utf8')).toBe('- [ ] [[list]]');
    expect(rerender).toHaveBeenCalledWith(true);
    expect(read.mock.calls.some(([file]) => file.path === 'unrelated.md')).toBe(false);
  });

  test('skips task text edits but detects list links and removal of the last task', async () => {
    const changed = write('changed.md', '- [ ] old');
    write('parent.md', '- [x] [[changed]]\n  - [x] local');
    write('child.md', '- [ ] child');
    links['parent.md'] = { 'changed.md': 1 };
    await plugin.handleFileOpen(changed);
    const read = jest.spyOn(vault, 'read');

    write('changed.md', '- [ ] new');
    await plugin.handleFileModify(changed);
    expect(read.mock.calls.map(([file]) => file.path)).toEqual(['changed.md']);

    write('changed.md', '- [[child]]');
    await plugin.handleFileModify(changed);
    expect(fs.readFileSync(path.join(root, 'parent.md'), 'utf8')).toBe('- [ ] [[changed]]\n  - [x] local');

    write('changed.md', 'no tasks');
    await plugin.handleFileModify(changed);
    expect(fs.readFileSync(path.join(root, 'parent.md'), 'utf8')).toBe('- [x] [[changed]]\n  - [x] local');
  });

  test('propagates ignore-tag changes and terminates cyclic backlinks', async () => {
    const changed = write('changed.md', '- [ ] child');
    write('parent.md', '- [ ] [[changed]]\n  - [x] local');
    links['parent.md'] = { 'changed.md': 1 };
    links['changed.md'] = { 'parent.md': 1 };
    await plugin.handleFileOpen(changed);

    write('changed.md', '#ignoretasktree\n- [ ] child');
    await plugin.handleFileModify(changed);
    expect(fs.readFileSync(path.join(root, 'parent.md'), 'utf8')).toBe('- [x] [[changed]]\n  - [x] local');

    write('changed.md', '- [ ] child');
    await plugin.handleFileModify(changed);
    expect(fs.readFileSync(path.join(root, 'parent.md'), 'utf8')).toBe('- [ ] [[changed]]\n  - [x] local');
  });

  test('updates diamond dependencies once and resolves aliased task links', async () => {
    const changed = write('changed.md', '- [x] child');
    write('left.md', '- [[changed|alias]]');
    write('right.md', '- [[changed]]');
    write('parent.md', '- [ ] [[left]] [[right]]');
    links['left.md'] = { 'changed.md': 1 };
    links['right.md'] = { 'changed.md': 1 };
    links['parent.md'] = { 'left.md': 1, 'right.md': 1 };
    const modify = jest.spyOn(vault, 'modify');

    await plugin.handleFileModify(changed);

    expect(fs.readFileSync(path.join(root, 'parent.md'), 'utf8')).toBe('- [x] [[left]] [[right]]');
    expect(modify.mock.calls.filter(([file]) => file.path === 'parent.md')).toHaveLength(1);
  });
});
