jest.mock('obsidian');
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import ProgressTrackerLablePlugin from '../main';
import { TaskTreeBuilder } from '../src/task-tree-builder';
import { App, MarkdownView, PluginManifest, TFile } from 'obsidian';
import { Vault } from './__mocks__/obsidian';

describe('cross-note ignore-tag updates', () => {
  let root: string;
  let vault: Vault;
  let plugin: any;
  let rerender: jest.Mock;

  const bTasks = '- [x] done\n- [ ] open one\n- [ ] open two';
  const cTasks = '- [x] done one\n- [x] done two';

  function write(name: string, content: string): TFile {
    fs.writeFileSync(path.join(root, name), content);
    const file = new TFile();
    file.path = name;
    return file;
  }

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'progress-ignore-updates-'));
    vault = new Vault(root);
    rerender = jest.fn();
    const view = Object.create(MarkdownView.prototype);
    view.file = { path: 'A.md' };
    view.previewMode = { rerender };
    const app = {
      vault,
      workspace: { getLeavesOfType: () => [{ view }] },
      metadataCache: {
        resolvedLinks: { 'A.md': { 'B.md': 1, 'C.md': 1 } },
        getFirstLinkpathDest: (link: string) =>
          vault.getAbstractFileByPath(link.endsWith('.md') ? link : `${link}.md`),
      },
    } as unknown as App;
    plugin = new ProgressTrackerLablePlugin(app, {} as PluginManifest);
    const modify = vault.modify.bind(vault);
    jest.spyOn(vault, 'modify').mockImplementation(async (file, content) => {
      await modify(file, content);
      await plugin.handleFileModify(file);
    });
  });

  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  test.each([
    ['ignoretasktree', false, true],
    ['ignoretasktree', false, false],
    ['ignoretasktree', true, true],
    ['ignoretasktree', true, false],
    ['customignore', false, true],
    ['customignore', false, false],
    ['customignore', true, true],
    ['customignore', true, false],
  ])('tag %s, initially ignored %s, B active %s', async (tag, initiallyIgnored, bActive) => {
    plugin.settings = { ignoreTag: tag, autoPropagateTaskStates: true };
    const a = write('A.md', '- [ ] parent\n  - [ ] [[B]]\n  - [x] [[C]]');
    const b = write('B.md', bTasks + (initiallyIgnored ? `\n#${tag}` : ''));
    const c = write('C.md', cTasks);
    const builder = new TaskTreeBuilder(root, tag);
    const aPath = path.join(root, a.path);
    const update = jest.spyOn(plugin, 'updateFileAndBacklinks');

    const expectProgress = (ignored: boolean) => {
      // An ignored task link remains a single unchecked task in A.
      const counts = ignored ? { completed: 2, total: 3 } : { completed: 3, total: 5 };
      const percent = ignored ? 67 : 60;
      expect(builder.buildFromFile(aPath).getCounts()).toEqual(counts);
      expect(new TaskTreeBuilder(root, tag).buildFromFile(aPath).getCounts()).toEqual(counts);
      expect(builder.buildFromFile(b.path).getCounts()).toEqual(
        ignored ? { completed: 0, total: 0 } : { completed: 1, total: 3 }
      );
      expect(builder.buildFromFile(c.path).getCounts()).toEqual({ completed: 2, total: 2 });
      expect(plugin.getPageProgress(a)).toBe(percent);
    };

    await plugin.handleFileOpen(bActive ? b : a);
    expect(plugin.pageIgnored).toBe(bActive && initiallyIgnored);
    const initialTasks = plugin.pageTasksCache;
    expectProgress(initiallyIgnored);

    for (const ignored of [!initiallyIgnored, initiallyIgnored]) {
      const before = rerender.mock.calls.length;
      await vault.modify(b, bTasks + (ignored ? `\n#${tag}` : ''));
      expect(update).toHaveBeenCalledWith('B.md', expect.any(Set), root);
      expect(update).toHaveBeenCalledWith('A.md', expect.any(Set), root);
      expect(rerender.mock.calls.length).toBeGreaterThan(before);
      expect(plugin.pageIgnored).toBe(bActive && ignored);
      expect(plugin.pageTasksCache).toEqual(initialTasks);
      expectProgress(ignored);
      expect(fs.readFileSync(path.join(root, c.path), 'utf8')).toBe(cTasks);
      update.mockClear();
    }

    await plugin.handleFileOpen(b);
    expect(plugin.pageIgnored).toBe(initiallyIgnored);
    expect(plugin.pageTasksCache).toHaveLength(3);
    await plugin.handleFileOpen(c);
    expect(plugin.pageIgnored).toBe(false);
    expect(plugin.pageTasksCache).toHaveLength(2);
    expectProgress(initiallyIgnored);
    await plugin.handleFileOpen(a);
    expect(plugin.pageIgnored).toBe(false);
    expectProgress(initiallyIgnored);
  });
});
