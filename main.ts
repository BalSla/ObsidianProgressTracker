import {
    App,
    Editor,
    MarkdownView,
    Plugin,
    PluginSettingTab,
    Setting,
    TFile
} from 'obsidian';
import * as path from 'path';
import { editorLivePreviewField } from "obsidian"; // Required for CM6 editor extensions
import { Extension, RangeSetBuilder } from '@codemirror/state';
import { ViewPlugin, Decoration, DecorationSet, ViewUpdate, WidgetType, EditorView } from '@codemirror/view';
import { TaskTreeBuilder } from './src/task-tree-builder';
import { updateParentStatuses, parseTasks, ParsedTaskInfo, haveTaskTrackingInputsChanged } from './src/auto-parent';
import { escapeRegex, containsTag } from './src/utils';


interface ProgressTrackerLableSettings {
    mySetting: string;
    inlineFieldName: string;
    representation: string;
    ignoreTag: string;
    autoPropagateTaskStates: boolean;
}

interface SourcePathField {
    sourcePath: string;
}

const DEFAULT_SETTINGS: ProgressTrackerLableSettings = {
    mySetting: 'default',
    inlineFieldName: 'COMPLETE',
    representation: 'Complete {percentage}% ({completed}/{total})',
    ignoreTag: 'ignoretasktree',
    autoPropagateTaskStates: true,
};

function resolveVaultPath(root: string, filePath: string): string | undefined {
    const abs = path.resolve(root, filePath);
    const rel = path.relative(root, abs);
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
        console.warn(`Skipping invalid path outside vault: ${filePath}`);
        return undefined;
    }
    return abs;
}

function getListTrackingInputs(lines: string[]): string[] {
    return lines.flatMap((line, index) => {
        const match = /^(\s*)-\s(.*)$/.exec(line);
        if (!match) return [];
        const links = Array.from(match[2].matchAll(/\[\[([^\]]+)\]\]/g), link => link[1].split('|')[0].trim());
        return [JSON.stringify([index, match[1].length, links])];
    });
}

export default class ProgressTrackerLablePlugin extends Plugin {
    settings!: ProgressTrackerLableSettings;
    private fileStates: Map<string, Map<number, boolean>> = new Map();
    private skipModify = false;
    // Plugin-level cache: only the active page's ParsedTaskInfo[]
    private pageTasksCache: ParsedTaskInfo[] | null = null;
    private pageListInputs: string[] | null = null;
    private pageIgnored: boolean | null = null;
    private lastOpenedFilePath: string | null = null;

    async onload() {
        await this.loadSettings();

        // This adds a settings tab so the user can configure various aspects of the plugin
        this.addSettingTab(new ProgressTrackerLableSettingTab(this.app, this));

        // Reading View Processor
        this.registerMarkdownPostProcessor((element, context) => {
            // Determine vault root directory for resolving links
            let vaultRoot = '';
            const adapter: any = this.app.vault.adapter;
            vaultRoot = typeof adapter.getBasePath === 'function'
                ? adapter.getBasePath()
                : '';
            const builder = new TaskTreeBuilder(vaultRoot, this.settings.ignoreTag);
            const fieldName = this.settings.inlineFieldName;
            const template = this.settings.representation;
            element.querySelectorAll("p, li").forEach(p => {
                const regex = new RegExp(`${escapeRegex(fieldName)}:\\[\\[([^\\]]*)\\]\\]`, 'g');
                const walker = document.createTreeWalker(p, NodeFilter.SHOW_TEXT);
                const replacements: Array<{node: Text, frag: DocumentFragment}> = [];
                let textNode: Text | null;
                while ((textNode = walker.nextNode() as Text | null)) {
                    const text = textNode.nodeValue || '';
                    regex.lastIndex = 0;
                    let match;
                    let lastIndex = 0;
                    const frag = document.createDocumentFragment();
                    while ((match = regex.exec(text))) {
                        const before = text.slice(lastIndex, match.index);
                        if (before) frag.append(before);
                        const linkName = match[1];
                        let filePath: string;
                        if (linkName && linkName.trim() !== '') {
                            let dir = '';
                            if (context.sourcePath) {
                                const lastSlash = context.sourcePath.lastIndexOf('/');
                                dir = lastSlash >= 0 ? context.sourcePath.slice(0, lastSlash) : '';
                            }
                            const filename = linkName.endsWith('.md') ? linkName : `${linkName}.md`;
                            filePath = dir ? `${dir}/${filename}` : filename;
                        } else {
                            filePath = context.sourcePath ?? '';
                        }
                        const resolved = resolveVaultPath(vaultRoot, filePath);
                        let display: string;
                        try {
                            if (!resolved) throw new Error('invalid');
                            const tree = builder.buildFromFile(resolved);
                            const counts = tree.getCounts();
                            const rawString = tree.getCompletionString();
                            if (counts.total === 0) {
                                display = rawString;
                            } else {
                                const percentage = Math.round((counts.completed / counts.total) * 100);
                                display = template
                                    .replace('{completed}', `${counts.completed}`)
                                    .replace('{total}', `${counts.total}`)
                                    .replace('{percentage}', `${percentage}`);
                                if (rawString.endsWith(' ❗')) {
                                    display += ' ❗';
                                }
                            }
                        } catch {
                            display = 'No tasks';
                        }
                        const span = document.createElement('span');
                        span.addClass('completed-task-reading');
                        span.setText(display);
                        frag.append(span);
                        lastIndex = match.index + match[0].length;
                    }
                    if (lastIndex === 0) continue;
                    const after = text.slice(lastIndex);
                    if (after) frag.append(after);
                    replacements.push({node: textNode, frag});
                }
                for (const {node, frag} of replacements) {
                    node.replaceWith(frag);
                }

                // Handle the case where Obsidian pre-renders [[link]] as <a class="internal-link">
                // before the post-processor runs (e.g. COMPLETE:[[SomePage]] → "COMPLETE:" text + <a>SomePage</a>)
                const prefixPattern = new RegExp(`${escapeRegex(fieldName)}:$`);
                const linkedReplacements: Array<{prevText: Text, linkEl: Element, beforeText: string, display: string}> = [];
                for (const linkEl of Array.from(p.querySelectorAll('a.internal-link'))) {
                    const prevNode = linkEl.previousSibling;
                    if (!prevNode || prevNode.nodeType !== Node.TEXT_NODE) continue;
                    const prevText = prevNode as Text;
                    const textContent = prevText.nodeValue || '';
                    const prefixMatch = prefixPattern.exec(textContent);
                    if (!prefixMatch) continue;
                    const rawLinkName = (linkEl as HTMLElement).dataset.href || '';
                    const pageName = rawLinkName.split('|')[0].trim();
                    let filePath: string;
                    if (pageName) {
                        let dir = '';
                        if (context.sourcePath) {
                            const lastSlash = context.sourcePath.lastIndexOf('/');
                            dir = lastSlash >= 0 ? context.sourcePath.slice(0, lastSlash) : '';
                        }
                        const filename = pageName.endsWith('.md') ? pageName : `${pageName}.md`;
                        filePath = dir ? `${dir}/${filename}` : filename;
                    } else {
                        filePath = context.sourcePath ?? '';
                    }
                    const resolved = resolveVaultPath(vaultRoot, filePath);
                    let display: string;
                    try {
                        if (!resolved) throw new Error('invalid');
                        const tree = builder.buildFromFile(resolved);
                        const counts = tree.getCounts();
                        const rawString = tree.getCompletionString();
                        if (counts.total === 0) {
                            display = rawString;
                        } else {
                            const percentage = Math.round((counts.completed / counts.total) * 100);
                            display = template
                                .replace('{completed}', `${counts.completed}`)
                                .replace('{total}', `${counts.total}`)
                                .replace('{percentage}', `${percentage}`);
                            if (rawString.endsWith(' ❗')) {
                                display += ' ❗';
                            }
                        }
                    } catch {
                        display = 'No tasks';
                    }
                    const beforeText = textContent.slice(0, prefixMatch.index);
                    linkedReplacements.push({prevText, linkEl, beforeText, display});
                }
                for (const {prevText, linkEl, beforeText, display} of linkedReplacements) {
                    const span = document.createElement('span');
                    span.addClass('completed-task-reading');
                    span.setText(display);
                    const frag = document.createDocumentFragment();
                    if (beforeText) frag.append(beforeText);
                    frag.append(span);
                    prevText.replaceWith(frag);
                    linkEl.remove();
                }
            });
        });

        // Live Preview Extension
        this.registerEditorExtension(this.createLivePreviewExtension());

        // Subscribe to vault modify event
        this.registerEvent(
            this.app.vault.on('modify', (file: TFile) => this.handleFileModify(file))
        );

        // Register handler for file/leaf open
        this.registerEvent(
            this.app.workspace.on('file-open', (file: TFile | null) => this.handleFileOpen(file))
        );
        // Register handler for file delete
        this.registerEvent(
            this.app.vault.on('delete', (file: TFile) => this.handleFileDelete(file))
        );

        // Immediately handle the currently active file on plugin load
        const activeFile = this.app.workspace.getActiveFile();
        if (activeFile) {
            await this.handleFileOpen(activeFile);
        }
    }

    // Remove related data from pageTasksCache when file is deleted
    private handleFileDelete(file: TFile) {
        this.pageTasksCache = null;
        this.pageListInputs = null;
        this.pageIgnored = null;
    }

    // Called when a file/leaf is opened
    private async handleFileOpen(file: TFile | null) {
        this.lastOpenedFilePath = file?.path ?? null;
        this.pageTasksCache = null;
        this.pageListInputs = null;
        this.pageIgnored = null;
        if (!file) return;
        // Read file content and parse tasks for this page
        let vaultRoot = '';
        const adapter: any = this.app.vault.adapter;
        vaultRoot = typeof adapter.getBasePath === 'function'
            ? adapter.getBasePath()
            : '';
        const absPath = resolveVaultPath(vaultRoot, file.path);
        if (!absPath) return;
        try {
            const content = await this.app.vault.read(file);
            const lines = content.split(/\r?\n/);
            const dir = path.dirname(absPath);
            const tasks = parseTasks(lines, dir, undefined, undefined, false);
            if (this.lastOpenedFilePath !== file.path) return;
            this.pageTasksCache = tasks;
            this.pageListInputs = getListTrackingInputs(lines);
            this.pageIgnored = containsTag(content, this.settings.ignoreTag);
        } catch (e) {
            console.error('[ProgressTracker] Failed to parse tasks for file', file.path, e);
        }
    }

    private createLivePreviewExtension(): Extension {
        const plugin = this; // Capture the plugin instance

        class CompleteWidget extends WidgetType {
            constructor(private readonly displayText: string) {
                super();
            }

            toDOM() {
                const span = document.createElement("span");
                span.className = "cm-completed-task-widget"; // Add a class for styling
                span.textContent = `[${this.displayText}]`;
                return span;
            }

            ignoreEvent() {
                return false;
            }
        }

        const completeTaskPlugin = ViewPlugin.fromClass(
            class {
                decorations: DecorationSet;
                regex: RegExp;

                constructor(view: EditorView) {
                    this.regex = new RegExp(`${escapeRegex(plugin.settings.inlineFieldName)}:\\[\\[([^\\]]*)\\]\\]`, 'g');
                    this.decorations = this.buildDecorations(view);
                }

                update(update: ViewUpdate) {
                    if (update.docChanged || update.viewportChanged || update.selectionSet) {
                        this.decorations = this.buildDecorations(update.view);
                    }
                }

                buildDecorations(view: EditorView): DecorationSet {
                    const rangeBuilder = new RangeSetBuilder<Decoration>();
                    const field = view.state.field(editorLivePreviewField);
                    if (!field) {
                        return rangeBuilder.finish();
                    }
                    const sourcePath = (field as unknown as SourcePathField).sourcePath;
                    let vaultRoot = '';
                    const adapter: any = plugin.app.vault.adapter;
                    vaultRoot = typeof adapter.getBasePath === 'function'
                        ? adapter.getBasePath()
                        : '';
                    const treeBuilder = new TaskTreeBuilder(vaultRoot, plugin.settings.ignoreTag);
                    for (const { from, to } of view.visibleRanges) {
                        const text = view.state.doc.sliceString(from, to);
                        let match;
                        while ((match = this.regex.exec(text))) {
                            const matchStart = from + match.index;
                            const matchLength = match[0].length;
                            const cursorPos = view.state.selection.main.head;
                            if (cursorPos >= matchStart && cursorPos <= matchStart + matchLength) {
                                continue;
                            }
                            let filePath: string;
                            const linkName = match[1];
                           // Determine target file path: if linkName empty, use current source path
                           if (linkName && linkName.trim() !== '') {
                               let dir = '';
                               if (sourcePath) {
                                   const lastSlash = sourcePath.lastIndexOf('/');
                                   dir = lastSlash >= 0 ? sourcePath.slice(0, lastSlash) : '';
                               }
                               const filename = linkName.endsWith('.md') ? linkName : `${linkName}.md`;
                               filePath = dir ? `${dir}/${filename}` : filename;
                           } else if (sourcePath) {
                               // Empty link: target is current page
                               filePath = sourcePath;
                           } else {
                               // Fallback to active file
                               const active = plugin.app.workspace.getActiveFile();
                               filePath = active?.path || '';
                           }
                            const resolved = resolveVaultPath(vaultRoot, filePath);
                            let displayText: string;
                            try {
                                if (!resolved) throw new Error('invalid');
                                const tree = treeBuilder.buildFromFile(resolved);
                                const counts = tree.getCounts();
                                const rawString = tree.getCompletionString();
                                if (counts.total === 0) {
                                    displayText = rawString;
                                } else {
                                    const percentage = Math.round((counts.completed / counts.total) * 100);
                                    displayText = plugin.settings.representation
                                        .replace('{completed}', `${counts.completed}`)
                                        .replace('{total}', `${counts.total}`)
                                        .replace('{percentage}', `${percentage}`);
                                    if (rawString.endsWith(' ❗')) {
                                        displayText += ' ❗';
                                    }
                                }
                            } catch {
                                displayText = 'No tasks';
                            }
                            rangeBuilder.add(
                                matchStart,
                                matchStart + matchLength,
                                Decoration.replace({
                                    widget: new CompleteWidget(displayText),
                                })
                            );
                        }
                    }
                    return rangeBuilder.finish();
                }
            },
            {
                decorations: (v) => v.decorations,
            }
        );
        return completeTaskPlugin;
    }


    onunload() {

    }

    async loadSettings() {
        this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
    }

    async saveSettings() {
        await this.saveData(this.settings);
    }

    // Handler for file modifications
    private async handleFileModify(file: TFile) {
        if (this.skipModify) {
            this.skipModify = false;
            return;
        }
        const modifiedPath = file.path;
        let root = '';
        const adapter: any = this.app.vault.adapter;
        root = typeof adapter.getBasePath === 'function'
            ? adapter.getBasePath()
            : '';
        try {
            const content = await this.app.vault.read(file);
            const lines = content.split(/\r?\n/);
            const dir = path.dirname(resolveVaultPath(root, modifiedPath) ?? '');
            const actualTasks = parseTasks(lines, dir, undefined, undefined, false);
            const listInputs = getListTrackingInputs(lines);
            const ignored = containsTag(content, this.settings.ignoreTag);
            const cached = this.pageTasksCache;
            if (
                this.lastOpenedFilePath === modifiedPath &&
                !haveTaskTrackingInputsChanged(cached, actualTasks) &&
                this.pageIgnored === ignored &&
                JSON.stringify(this.pageListInputs) === JSON.stringify(listInputs)
            ) {
                this.pageTasksCache = actualTasks;
                return;
            }
        } catch (e) {
            console.error('[ProgressTracker] Error comparing cache for file', modifiedPath, e);
        }
        const visited = new Set<string>();
        await this.updateFileAndBacklinks(modifiedPath, visited, root);
    }
    private async updateFileAndBacklinks(filePath: string, visited: Set<string>, root: string) {
        if (visited.has(filePath)) return;
        visited.add(filePath);
        const abstract = this.app.vault.getAbstractFileByPath(filePath);
        if (!(abstract instanceof TFile)) return;
        try {
            const content = await this.app.vault.read(abstract);
            const prev = this.fileStates.get(filePath);
            const builder = new TaskTreeBuilder(root, this.settings.ignoreTag, (linkPath, sourcePath) => {
                const sourceVaultPath = path.relative(root, sourcePath);
                const linkedFile = this.app.metadataCache.getFirstLinkpathDest?.(linkPath, sourceVaultPath);
                return linkedFile?.path;
            });
            const ignored = containsTag(content, this.settings.ignoreTag);
            const result = ignored ? { content, state: new Map<number, boolean>() } : updateParentStatuses(
                content,
                prev,
                filePath,
                root,
                this.settings.ignoreTag,
                this.settings.autoPropagateTaskStates,
                builder
            );
            this.fileStates.set(filePath, result.state);
            if (result.content !== content) {
                this.skipModify = true;
                await this.app.vault.modify(abstract, result.content);
            }
            if (this.lastOpenedFilePath === filePath) {
                const cachePath = resolveVaultPath(root, filePath);
                const currentTasks = parseTasks(
                    result.content.split(/\r?\n/),
                    path.dirname(cachePath ?? ''),
                    undefined,
                    undefined,
                    false
                );
                this.pageTasksCache = currentTasks;
                this.pageListInputs = getListTrackingInputs(result.content.split(/\r?\n/));
                this.pageIgnored = ignored;
            }
        } catch (e) {
            console.error(e);
        }

        const leaves = this.app.workspace.getLeavesOfType("markdown");
        for (const leaf of leaves) {
            if (leaf.view instanceof MarkdownView && leaf.view.file?.path === filePath) {
                leaf.view.previewMode.rerender(true);
            }
        }

        const backlinks = findBacklinkSources(this.app, filePath);
        for (const source of backlinks) {
            if (visited.has(source)) continue;
            const sourceFile = this.app.vault.getAbstractFileByPath(source);
            if (!(sourceFile instanceof TFile)) continue;
            let sourceContent: string;
            try {
                sourceContent = await this.app.vault.read(sourceFile);
            } catch (e) {
                console.error('[ProgressTracker] Failed to read backlink source', source, e);
                continue;
            }
            const sourcePath = resolveVaultPath(root, source);
            const targetPath = resolveVaultPath(root, filePath);
            if (!sourcePath || !targetPath) continue;
            const builder = new TaskTreeBuilder(root, this.settings.ignoreTag, (linkPath, currentPath) =>
                this.app.metadataCache.getFirstLinkpathDest?.(linkPath, path.relative(root, currentPath))?.path
            );
            const dependsOnTarget = !containsTag(sourceContent, this.settings.ignoreTag) &&
                sourceContent.split(/\r?\n/).some(line => {
                    const match = /^\s*-\s(.*)$/.exec(line);
                    if (!match) return false;
                    return Array.from(match[1].matchAll(/\[\[([^\]]+)\]\]/g)).some(link => {
                        const linkPath = link[1].split('|')[0].trim();
                        return linkPath && builder.resolveLinkPath(linkPath, sourcePath) === targetPath;
                    });
                });
            if (dependsOnTarget) {
                await this.updateFileAndBacklinks(source, visited, root);
            } else {
                for (const leaf of this.app.workspace.getLeavesOfType("markdown")) {
                    if (leaf.view instanceof MarkdownView && leaf.view.file?.path === source) {
                        leaf.view.previewMode.rerender(true);
                    }
                }
            }
        }
    }

    /**
     * Calculate the completion percentage for a note.
     * Other plugins can call this method to obtain a page's progress.
     *
     * @param file A TFile instance or a vault-relative file path
     * @returns Progress percentage rounded to the nearest whole number
     */
    public getPageProgress(file: TFile | string): number {
        let vaultRoot = '';
        const adapter: any = this.app.vault.adapter;
        vaultRoot = typeof adapter.getBasePath === 'function'
            ? adapter.getBasePath()
            : '';
        const targetPath = typeof file === 'string' ? file : file.path;
        const resolved = resolveVaultPath(vaultRoot, targetPath);
        if (!resolved) {
            throw new Error(`Invalid path: ${targetPath}`);
        }
        const builder = new TaskTreeBuilder(vaultRoot, this.settings.ignoreTag);
        const tree = builder.buildFromFile(resolved);
        const counts = tree.getCounts();
        if (counts.total === 0) return 0;
        return Math.round((counts.completed / counts.total) * 100);
    }
}

function findBacklinkSources(app: App, targetPath: string): string[] {
  const backlinks = app.metadataCache.resolvedLinks;
  const sources: string[] = [];

  for (const [sourcePath, targets] of Object.entries(backlinks)) {
    if (typeof targets === 'object' && targets !== null) {
      const typedTargets = targets as Record<string, number>;

      if (typedTargets[targetPath]) {
        sources.push(sourcePath);
      }
    }
  }
  return sources;
}

class ProgressTrackerLableSettingTab extends PluginSettingTab {
     plugin: ProgressTrackerLablePlugin;

     constructor(app: App, plugin: ProgressTrackerLablePlugin) {
         super(app, plugin);
         this.plugin = plugin;
     }

     display(): void {
         const { containerEl } = this;

         containerEl.empty();

         new Setting(containerEl)
             .setName('Inline Field Name')
             .setDesc('The name of the inline field tag (e.g., COMPLETE)')
             .addText(text => text
                 .setPlaceholder('Enter inline field name')
                 .setValue(this.plugin.settings.inlineFieldName)
                 .onChange(async (value: string) => {
                     this.plugin.settings.inlineFieldName = value;
                     await this.plugin.saveSettings();
                 }));

         new Setting(containerEl)
             .setName('Representation Template')
             .setDesc('Template for display using {completed}, {total}, and {percentage}')
             .addText(text => text
                 .setPlaceholder('e.g., Complete {percentage}% ({completed}/{total})')
                 .setValue(this.plugin.settings.representation)
                 .onChange(async (value: string) => {
                     this.plugin.settings.representation = value;
                     await this.plugin.saveSettings();
                 }));

         new Setting(containerEl)
             .setName('Ignore Tag')
             .setDesc('Tag to ignore pages (without #), e.g., ignoretasktree')
             .addText(text => text
                 .setPlaceholder('Enter ignore tag')
                 .setValue(this.plugin.settings.ignoreTag)
                 .onChange(async (value: string) => {
                     this.plugin.settings.ignoreTag = value;
                     await this.plugin.saveSettings();
                 }));

         new Setting(containerEl)
             .setName('Auto Propagate Task States')
             .setDesc('Automatically check/uncheck parent tasks when all children change state')
             .addToggle(toggle => toggle
                 .setValue(this.plugin.settings.autoPropagateTaskStates)
                 .onChange(async (value: boolean) => {
                     this.plugin.settings.autoPropagateTaskStates = value;
                     await this.plugin.saveSettings();
                 }));
    }
}
