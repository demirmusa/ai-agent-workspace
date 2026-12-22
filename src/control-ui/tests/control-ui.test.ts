import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { Window } from 'happy-dom';
import { readFile, mkdtemp, mkdir, writeFile, rm, rename, utimes, appendFile } from 'node:fs/promises';
import { closeWindow, runUiScripts, uiScriptSource, uiStyleSource, isAppScript } from './ui-sources.js';
import { tmpdir } from 'node:os';
import { join, delimiter } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { buildUiBundle } from '../../scripts/ui-bundle.js';
import { fakeAgentCli } from '../../control-server/tests/helpers/fake-agent-cli.js';
import { seedCodexAgentFamily } from '../../control-server/tests/helpers/agent-history-fixture.js';
import { ControlGitHub } from '../../plugins/github/client.js';
import { startControlServer, type RunningControlServer } from '../../control-server/server.js';
import { aiProviders, type ProviderAccountsStatus } from '../../control-server/ai-providers/index.js';
import type { ProcessEvidence } from '../../control-server/live-sessions.js';
import { everyProvider } from '../../control-server/tests/helpers/every-provider.js';

/** Legacy stream-mode coverage: Continue itself always asks for the native terminal, so the next resume request is rewritten once to a stream run with an instruction. */
function resumeOnceInStream(window: Window, message: string): void {
  const base = window.fetch;
  window.fetch = (async (path: string, init?: RequestInit) => {
    if (String(path).endsWith('/resume') && init?.method === 'POST') { window.fetch = base; expect(JSON.parse(String(init.body))).toEqual({ message: '', terminalMode: 'pty' }); init = { ...init, body: JSON.stringify({ message, terminalMode: 'stream' }) }; }
    return base(path, init);
  }) as unknown as Window['fetch'];
}

describe('control center renderer with the real local API', () => {
  let window: Window;
  let server: RunningControlServer;
  let directory: string;
  let nativeEvidence: ProcessEvidence;
  const element = <T extends HTMLElement = HTMLElement>(selector: string): T => {
    const result = window.document.querySelector(selector);
    if (!result) throw new Error(`Missing UI element: ${selector}`);
    return result as unknown as T;
  };
  const click = (selector: string): void => element(selector).click();
  /** After a test edits the state directly: the next broadcast compares every record, saves and sends what changed. */
  const broadcastEdits = (): void => { (server.service as unknown as { broadcaster: { changed(change: { full: true }): void } }).broadcaster.changed({ full: true }); };
  const selectTask = (id: string): void => { element(`[data-open-task="${id}"]`).dispatchEvent(new window.MouseEvent('click',{bubbles:true,ctrlKey:true}) as unknown as Event); };
  const input = (selector: string, value: string): void => { (element(selector) as HTMLInputElement).value = value; };
  const edit = (selector: string, value: string): void => { const target = element<HTMLInputElement>(selector); target.value = value; for (const type of ['input', 'change']) target.dispatchEvent(new window.Event(type, { bubbles: true }) as unknown as Event); };
  const submit = (selector: string): void => { element(selector).dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }) as unknown as Event); };
  const wait = (assertion: () => void): Promise<void> => vi.waitFor(assertion, { timeout: 10_000, interval: 25 });
  // Answers the app's confirmation dialog (confirmModal) with its confirm button.
  const confirmDialog = async (): Promise<void> => { await wait(() => expect(element('#modal').hasAttribute('open')).toBe(true)); submit('#modal form'); };
  const typeDraft = (selector: string, value: string): void => { const field = element<HTMLInputElement>(selector); field.value = value; field.dispatchEvent(new window.Event('input', { bubbles: true }) as unknown as Event); };
  const sendAI = (message: string): void => { input('#ai-message', message); submit('#ai-composer'); };
  // Inline Bilgiler fields save on change, as a browser does on select or blur.
  const commit = (selector: string, value?: string): void => { const field = element<HTMLInputElement>(selector); if (value !== undefined) field.value = value; field.dispatchEvent(new window.Event('change', { bubbles: true }) as unknown as Event); };

  const assertModalShell = (): void => {
    const modal=element('#modal'),frame=element('#modal .modal-frame'),body=element('#modal .modal-body'),footer=element('#modal .modal-footer');
    expect(modal.hasAttribute('open')).toBe(true);expect(modal.classList.contains('app-modal')).toBe(true);expect(modal.getAttribute('aria-labelledby')).toBe('modal-title');
    expect(window.document.querySelectorAll('#modal .modal-header')).toHaveLength(1);expect(window.document.querySelectorAll('#modal .modal-body')).toHaveLength(1);expect(window.document.querySelectorAll('#modal .modal-footer')).toHaveLength(1);
    expect(element('#modal .modal-header').parentElement?.id).toBe('modal-content');expect(frame.parentElement?.id).toBe('modal-content');expect(body.parentElement).toBe(frame);expect(footer.parentElement).toBe(frame);
    expect(body.querySelector('.modal-footer')).toBeNull();expect(element('#close-modal').getAttribute('aria-label')).toBe('Pencereyi kapat');expect(footer.querySelector('[data-action="close-modal"]')).not.toBeNull();
    const form=frame.tagName==='FORM'?frame:null;if(form){expect(form).toBe(frame);expect([...form.children]).toEqual([body,footer]);expect(footer.querySelector('button[type="submit"]')?.closest('form')).toBe(form);expect(footer.querySelector('.form-error')).not.toBeNull();}
  };

  // Runs project terminals through the PTY host built from source with the installed node-pty.
  async function createProject(): Promise<void> {
    click('#create-project'); input('#field-name', 'Renderer QA'); input('#field-repositoryPath', directory); submit('#modal form');
    await wait(() => expect(element('#breadcrumb-project').textContent).toBe('Renderer QA'));
  }
  it('dismisses top errors after ten seconds and gives replacement errors a fresh timeout', () => {
    vi.useFakeTimers();
    const schedule = vi.spyOn(window, 'setTimeout').mockImplementation(globalThis.setTimeout as any);
    const cancel = vi.spyOn(window, 'clearTimeout').mockImplementation(globalThis.clearTimeout as any);
    try {
      window.eval('error("First failure")');
      expect(element('#error-banner').hidden).toBe(false);
      vi.advanceTimersByTime(9_999);
      expect(element('#error-banner').hidden).toBe(false);
      window.eval('error("Replacement failure")');
      vi.advanceTimersByTime(1);
      expect(element('#error-banner').hidden).toBe(false);
      expect(element('#error-banner').textContent).toContain('Replacement failure');
      vi.advanceTimersByTime(9_998);
      expect(element('#error-banner').hidden).toBe(false);
      vi.advanceTimersByTime(1);
      expect(element('#error-banner').hidden).toBe(true);

      window.eval('error("Close manually")');
      click('#dismiss-error');
      expect(element('#error-banner').hidden).toBe(true);
      expect(vi.getTimerCount()).toBe(0);

      window.eval('error("Leaving the page")');
      window.dispatchEvent(new window.Event('pagehide'));
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      schedule.mockRestore();
      cancel.mockRestore();
      vi.useRealTimers();
    }
  });
  it('shows completing tasks in the Done column without counting them as completed', async () => {
    await createProject();
    const project = server.service.snapshot().projects[0]!;
    const task = server.service.createTask({ projectId: project.id, title: 'Waiting for merge and cleanup', status: 'completing' });
    await wait(() => {
      const card = element(`[data-board-column="done"] [data-open-task="${task.id}"]`);
      expect(card.querySelector('.task-status-chip')?.textContent).toBe('Tamamlanıyor');
      expect(element('#task-count').textContent).toContain('0 tamamlandı');
    });
    expect(window.eval("AIWSUI.tone('completing')")).toBe('running');
    click('#overview-nav');
    expect(element(`.project-board-group [data-open-task="${task.id}"] .task-status-chip`).textContent).toBe('Tamamlanıyor');
  });

  it('selects column headers and archives selected completed and unfinished tasks without changing their status', async () => {
    await createProject();
    const project=server.service.snapshot().projects[0]!;
    const done=server.service.createTask({projectId:project.id,title:'Finished one',status:'done'});
    const otherDone=server.service.createTask({projectId:project.id,title:'Finished two',status:'done'});
    const unfinished=server.service.createTask({projectId:project.id,title:'Unfinished'});
    await wait(()=>expect(window.document.querySelectorAll('#board [data-open-task]')).toHaveLength(3));
    click('[data-drop-status="done"] [data-select-column]');
    expect(element('#task-selection-count').textContent).toBe('2 görev seçili');
    expect(element('[data-drop-status="done"] [data-select-column]').getAttribute('aria-pressed')).toBe('true');
    click('[data-drop-status="done"] [data-select-column]');
    expect(element('#task-selection-count').textContent).toBe('0 görev seçili');
    click('[data-drop-status="done"] [data-select-column]');click('#archive-selected-tasks');
    await wait(()=>expect(server.service.task(done.id).archivedAt).toBeTruthy());
    await wait(()=>expect(window.document.querySelectorAll('#board [data-open-task]')).toHaveLength(1));
    expect(server.service.task(done.id).status).toBe('done');expect(server.service.task(otherDone.id).status).toBe('done');
    await wait(()=>expect(element<HTMLButtonElement>('#archive-view').disabled).toBe(false));
    selectTask(unfinished.id);click('#archive-selected-tasks');
    await wait(()=>expect(server.service.task(unfinished.id).archivedAt).toBeTruthy());
    await wait(()=>expect(element<HTMLButtonElement>('#archive-selected-tasks').disabled).toBe(true));
    await wait(()=>expect(element<HTMLButtonElement>('#archive-view').disabled).toBe(false));
    click('#archive-view');
    await wait(()=>expect(window.document.querySelectorAll('#board [data-open-task]')).toHaveLength(3));
    expect(element(`[data-open-task="${done.id}"]`).textContent).toContain('Tamamlandı');
    expect(element(`[data-open-task="${unfinished.id}"]`).textContent).toContain('Bekleyen');
    selectTask(done.id);selectTask(unfinished.id);click('#archive-selected-tasks');
    await wait(()=>expect(server.service.task(unfinished.id).archivedAt).toBeUndefined());
    await wait(()=>expect(window.document.querySelectorAll('#board [data-open-task]')).toHaveLength(1));
    expect(server.service.task(otherDone.id).archivedAt).toBeTruthy();
    expect(server.service.task(done.id).status).toBe('done');
    await wait(()=>expect(element<HTMLButtonElement>('#archive-view').disabled).toBe(false));
    click('#list-view');click('[data-select-column]');
    expect(element('#task-selection-count').textContent).toBe('1 görev seçili');
    click('#archive-view');expect(element('#task-selection-count').textContent).toBe('0 görev seçili');
    expect(window.document.querySelectorAll('#board [data-open-task]')).toHaveLength(2);
  });
  it('multi-selects board cards with their checkboxes, without a modifier key, and archives them together', async () => {
    await createProject();const project=server.service.snapshot().projects[0]!;
    const first=server.service.createTask({projectId:project.id,title:'First'});
    const second=server.service.createTask({projectId:project.id,title:'Second',status:'ready'});
    const kept=server.service.createTask({projectId:project.id,title:'Kept'});
    await wait(()=>expect(window.document.querySelectorAll('#board [data-open-task]')).toHaveLength(3));
    click(`[data-open-task="${first.id}"] [data-select-task]`);click(`[data-open-task="${second.id}"] [data-select-task]`);
    expect(element('#task-selection-count').textContent).toBe('2 görev seçili');
    expect(element('#task-panel').hidden).toBe(true);
    expect(element('#board').classList.contains('has-task-selection')).toBe(true);
    expect(element(`[data-open-task="${first.id}"]`).getAttribute('aria-pressed')).toBe('true');
    click(`[data-open-task="${first.id}"] [data-select-task]`);expect(element('#task-selection-count').textContent).toBe('1 görev seçili');
    click(`[data-open-task="${first.id}"] [data-select-task]`);click('#archive-selected-tasks');
    await wait(()=>expect(server.service.task(first.id).archivedAt).toBeTruthy());
    expect(server.service.task(second.id).archivedAt).toBeTruthy();expect(server.service.task(kept.id).archivedAt).toBeUndefined();
    await wait(()=>expect(window.document.querySelectorAll('#board [data-open-task]')).toHaveLength(1));
    expect(element('#board').classList.contains('has-task-selection')).toBe(false);
  });
  it('limits header selection to visible tasks and retains selection when archiving fails', async () => {
    await createProject();const project=server.service.snapshot().projects[0]!;
    const visible=server.service.createTask({projectId:project.id,title:'Matching finished',status:'done'});
    const hidden=server.service.createTask({projectId:project.id,title:'Hidden finished',status:'done'});
    await wait(()=>expect(window.document.querySelectorAll('#board [data-open-task]')).toHaveLength(2));
    input('#search','Matching');element('#search').dispatchEvent(new window.Event('input',{bubbles:true}) as unknown as Event);
    click('[data-drop-status="done"] [data-select-column]');expect(element('#task-selection-count').textContent).toBe('1 görev seçili');
    const failure=vi.spyOn(server.service,'setTasksArchived').mockImplementationOnce(()=>{throw new Error('Archive unavailable');});
    click('#archive-selected-tasks');
    await wait(()=>expect(element('#error-banner').textContent).toContain('Archive unavailable'));
    await wait(()=>expect(element<HTMLButtonElement>('#archive-selected-tasks').disabled).toBe(false));
    expect(element('#task-selection-count').textContent).toBe('1 görev seçili');
    expect(server.service.task(visible.id).archivedAt).toBeUndefined();failure.mockRestore();
    click('#archive-selected-tasks');await wait(()=>expect(server.service.task(visible.id).archivedAt).toBeTruthy());
    await wait(()=>expect(element<HTMLButtonElement>('#archive-view').disabled).toBe(false));
    expect(server.service.task(hidden.id).archivedAt).toBeUndefined();
    click('#overview-nav');click('#archive-view');
    await wait(()=>expect(window.document.querySelectorAll('#board [data-open-task]')).toHaveLength(1));
    expect(element(`[data-open-task="${visible.id}"]`).textContent).toContain('Tamamlandı');
    click('.swimlane-head-cell:last-child [data-select-column]');expect(element('#task-selection-count').textContent).toBe('1 görev seçili');
  });
  /** Monaco itself is not loaded in tests: a stand-in with the same calls records the models the editors show; editor is the last one created. */
  const installMonacoStub=():void=>{window.eval(`(()=>{const models=new Map(),registered=[{id:'plaintext',extensions:['.txt']},{id:'typescript',extensions:['.ts','.tsx']},{id:'javascript',extensions:['.js','.jsx']},{id:'json',extensions:['.json']},{id:'html',extensions:['.html']},{id:'dockerfile',extensions:['.dockerfile'],filenames:['Dockerfile']},{id:'shell',extensions:['.sh','.bash']},{id:'ini',extensions:['.ini']},{id:'python',extensions:['.py']},{id:'markdown',extensions:['.md']}],tokenizers={},stub=window.monacoStub={themes:[],editor:null,editors:[],registered,tokenizers};
      class Model{constructor(value,language,uri){this.value=value;this.language=language;this.uri=uri;this.id=1;this.listeners=[];}getValue(){return this.value;}setValue(value){this.value=value;this.id++;for(const listener of this.listeners)listener();}getAlternativeVersionId(){return this.id;}onDidChangeContent(listener){this.listeners.push(listener);}dispose(){models.delete(this.uri);}}
      window.monaco={Uri:{file:path=>path},languages:{getLanguages:()=>registered,register:lang=>registered.push(lang),setMonarchTokensProvider:(id,provider)=>{tokenizers[id]=provider;}},editor:{defineTheme:(name,data)=>stub.themes.push({name,...data}),setTheme(){},getModel:uri=>models.get(uri),createModel(value,language,uri){const model=new Model(value,language,uri);models.set(uri,model);return model;},
        create(host,options){stub.options=options;stub.editor={host,model:null,options:{},updateOptions(options){Object.assign(this.options,options);},setModel(model){this.model=model;},getModel(){return this.model;},saveViewState(){return {};},restoreViewState(){},focus(){},layout(){},scrollTop:0,scrolls:[],getScrollTop(){return this.scrollTop;},setScrollTop(top){this.scrollTop=top;for(const listener of this.scrolls)listener({scrollTopChanged:true});},getScrollHeight(){return 1100;},getLayoutInfo(){return {height:100};},onDidScrollChange(listener){this.scrolls.push(listener);},dispose(){this.disposed=true;}};stub.editors.push(stub.editor);return stub.editor;}}};})()`);};
  it('shows a Markdown file as text, side by side or rendered, and follows its edits, scrolling and links', async () => {
    await mkdir(join(directory,'docs'));await writeFile(join(directory,'docs','guide.md'),'# Guide\n');await writeFile(join(directory,'docs','next.md'),'# Next page\n');
    await createProject();installMonacoStub();
    for(const path of ['../../node_modules/marked/marked.min.js','../../node_modules/dompurify/dist/purify.min.js'])window.eval(await readFile(new URL(path,import.meta.url),'utf8'));
    const openTabs=()=>[...window.document.querySelectorAll('.file-editor [data-editor-file]')].map(tab=>tab.getAttribute('data-editor-file'));
    const saved=()=>JSON.parse(String(window.eval('localStorage.getItem(`aiws.editor-layout.${project().id}`)'))).groups.g1.modes;
    window.eval('openProjectFile("docs/guide.md")');await wait(()=>expect(window.eval('monacoStub.editor?.model?.getValue()')).toBe('# Guide\n'));
    const view=element('.markdown-preview'),host=element('.file-editor-host'),divider=element('.file-editor-panes>.split-resizer');
    const shows=()=>({text:!host.hidden,view:!view.hidden,divider:!divider.hidden,mode:element('.file-editor-modes .active').dataset.editorMode});
    expect(shows()).toEqual({text:true,view:false,divider:false,mode:'text'});expect(saved()).toEqual({});expect(window.eval('monacoStub.editor.options.wordWrap')).toBe('on');
    // Side by side, the view follows the edits and the scrolling of the text.
    click('[data-editor-mode="split"]');expect(shows()).toEqual({text:true,view:true,divider:true,mode:'split'});expect(saved()).toEqual({'docs/guide.md':'split'});
    await wait(()=>expect(view.textContent).toContain('Guide'));
    Object.defineProperties(view,{scrollHeight:{configurable:true,value:500},clientHeight:{configurable:true,value:100}});
    window.eval('monacoStub.editor.setScrollTop(500)');expect(view.scrollTop).toBe(200);
    window.eval('monacoStub.editor.model.setValue("[next](next.md)")');await wait(()=>expect(view.querySelector('[data-preview-file]')).not.toBeNull());
    // Ctrl+Shift+V switches between the page and the text.
    const press=()=>host.dispatchEvent(new window.KeyboardEvent('keydown',{key:'V',ctrlKey:true,shiftKey:true,bubbles:true,cancelable:true}) as unknown as Event);
    press();expect(shows()).toEqual({text:false,view:true,divider:false,mode:'preview'});press();expect(shows()).toEqual({text:true,view:false,divider:false,mode:'text'});press();
    // A link keeps the view it was followed from; a file opened from the project opens as text, and other files have no views.
    (view.querySelector('[data-preview-file]') as unknown as HTMLElement).click();await wait(()=>expect(view.textContent).toContain('Next page'));
    expect(openTabs()).toEqual(['docs/guide.md','docs/next.md']);expect(saved()).toEqual({'docs/guide.md':'preview','docs/next.md':'preview'});
    await writeFile(join(directory,'docs','last.md'),'# Last\n');window.eval('openProjectFile("docs/last.md")');
    await wait(()=>expect(window.eval('monacoStub.editor.model.getValue()')).toBe('# Last\n'));expect(shows().mode).toBe('text');expect(view.hidden).toBe(true);
    await writeFile(join(directory,'plain.txt'),'plain');window.eval('openProjectFile("plain.txt")');await wait(()=>expect(window.eval('monacoStub.editor.model.getValue()')).toBe('plain'));expect(element('.file-editor-modes').hidden).toBe(true);
  });
  it('names an open file by its type icon, as the files panel does', async () => {
    await mkdir(join(directory,'src'));await writeFile(join(directory,'src','app.test.ts'),'let a');await writeFile(join(directory,'.dockerignore'),'x');
    await createProject();installMonacoStub();
    const glyph=(root:string)=>element(`${root} .file-glyph`).getAttribute('data-glyph');
    const icon=(name:string)=>window.eval(`(()=>{const box=document.createElement('div');box.innerHTML=AIWSFiles.fileIcon(${JSON.stringify(name)});return [box.firstChild.dataset.glyph,/--file-([a-z]+)/.exec(box.innerHTML)[1]];})()`) as [string,string];
    // The whole name decides first, then the longest known ending; an unknown one is a plain file.
    expect(icon('docs/README.md')).not.toEqual(icon('docs/guide.md'));expect(icon('GUIDE.MD')).toEqual(icon('guide.md'));expect(icon('tsconfig.json')).not.toEqual(icon('a.json'));
    expect(icon('.env.local')).toEqual(icon('.env'));expect(icon('.coveragerc')).toEqual(icon('unknown'));expect(icon('.dockerignore')).not.toEqual(icon('.gitignore'));
    click('#files-toggle');await wait(()=>expect(element('[data-file-path=".dockerignore"]')).toBeTruthy());expect(glyph('[data-file-path=".dockerignore"]')).toBe(icon('.dockerignore')[0]);
    window.eval('openProjectFile("src/app.test.ts")');await wait(()=>expect(window.eval('monacoStub.editor?.model?.getValue()')).toBe('let a'));
    expect(glyph('[data-editor-file="src/app.test.ts"]')).toBe(icon('a.test.ts')[0]);expect(element('.file-editor-tab-label').textContent).toBe('app.test.ts');
    expect(element('[data-editor-file="src/app.test.ts"]').title).toBe('src/app.test.ts');
    // Monaco's context menu opens in the host and takes Monaco's theme colours from this class.
    expect(element('.file-editor-host').classList.contains('monaco-component')).toBe(true);
  });
  it('plays videos and sounds of the project in the editor and offers the default program for one it cannot play', async () => {
    await writeFile(join(directory,'film.mp4'),Buffer.alloc(3*1024*1024));await writeFile(join(directory,'song.mp3'),Buffer.from([0,1]));
    await createProject();installMonacoStub();window.eval('openProjectFile("film.mp4")');
    await wait(()=>expect(window.document.querySelector('.file-editor-preview video')).not.toBeNull());
    const video=element('.file-editor-preview video'),source=String(video.getAttribute('src'));
    expect(source).toMatch(/^\/api\/projects\/[^/]+\/files\/media\?path=film\.mp4&expires=\d+&token=/);expect(video.hasAttribute('controls')).toBe(true);expect(element('.file-editor-preview-size').textContent).toBe('3.0 MB');
    const part=await window.eval(`fetch(${JSON.stringify(source)},{headers:{Range:'bytes=0-9'}}).then(response=>response.status+' '+response.headers.get('content-range'))`);expect(part).toBe('206 bytes 0-9/3145728');
    // The browser reports what it cannot play; showing the file again tries once more.
    video.dispatchEvent(new window.Event('error') as unknown as Event);expect(element('.file-editor-message').textContent).toContain('Bu dosya burada oynatılamıyor.');expect(element('[data-editor-launch]')).toBeTruthy();expect(element('.file-editor-preview').hidden).toBe(true);
    window.eval('openProjectFile("song.mp3")');await wait(()=>expect(window.document.querySelector('.file-editor-preview audio')).not.toBeNull());expect(window.document.querySelector('.file-editor-preview video')).toBeNull();
    click('[data-editor-file="film.mp4"]');await wait(()=>expect(window.document.querySelector('.file-editor-preview video')).not.toBeNull());expect(element('.file-editor-message').hidden).toBe(true);
  });
  it('selects the shown file in the files panel and keeps the line of its tab at the bottom', async () => {
    await mkdir(join(directory,'docs','deep'),{recursive:true});for(const path of ['a.txt','b.txt','c.txt','d.txt','docs/deep/e.txt'])await writeFile(join(directory,path),path);
    await createProject();installMonacoStub();
    const selected=()=>[...window.document.querySelectorAll('.project-files-tree .selected')].map(row=>row.getAttribute('data-file-path'));
    const open=async(path:string)=>{window.eval(`openProjectFile(${JSON.stringify(path)})`);await wait(()=>expect(window.eval('monacoStub.editor?.model?.getValue()')).toBe(path));};
    // Two tabs fit on a line; layout itself is not computed in tests.
    Object.defineProperty(window.HTMLElement.prototype,'offsetTop',{configurable:true,get(this:HTMLElement){return this.classList.contains('file-editor-tab')?2+26*Math.floor([...this.parentElement!.children].indexOf(this)/2):0;}});
    const moved=()=>[...window.document.querySelectorAll<HTMLElement>('.file-editor-tab')].map(tab=>tab.style.translate);
    for(const path of ['a.txt','b.txt','c.txt','d.txt','docs/deep/e.txt'])await open(path);
    expect(moved()).toEqual(['','','','','']);
    // The first line goes under the other two, which move up.
    click('[data-editor-file="b.txt"]');expect(moved()).toEqual(['0 52px','0 52px','0 -26px','0 -26px','0 -26px']);
    click('[data-editor-file="c.txt"]');expect(moved()).toEqual(['','','0 26px','0 26px','0 -26px']);
    // A panel that opens selects the shown file, and follows it from then on, into folders that were closed.
    click('#files-toggle');await wait(()=>expect(selected()).toEqual(['c.txt']));
    click('[data-editor-file="docs/deep/e.txt"]');await wait(()=>expect(selected()).toEqual(['docs/deep/e.txt']));
    click('[data-editor-close="docs/deep/e.txt"]');await wait(()=>expect(selected()).toEqual(['d.txt']));
    // A search stays as it is; the file is selected once the tree is back.
    const search=element<HTMLInputElement>('[data-files-search]');search.value='a.txt';search.dispatchEvent(new window.Event('input',{bubbles:true}) as unknown as Event);await wait(()=>expect(selected()).toEqual(['a.txt']));
    click('[data-editor-file="b.txt"]');expect(search.value).toBe('a.txt');
    search.value='';search.dispatchEvent(new window.Event('input',{bubbles:true}) as unknown as Event);await wait(()=>expect(selected()).toEqual(['b.txt']));
  });
  it('opens a file from the files panel in the Monaco editor tab and saves, keeps or reconciles its changes', async () => {
    const notes=join(directory,'notes.md'),onDisk=()=>readFile(notes,'utf8');
    await writeFile(notes,'first\n');await writeFile(join(directory,'other.txt'),'other');await writeFile(join(directory,'image.bin'),Buffer.from([0,1,2,3]));await mkdir(join(directory,'docs'));await writeFile(join(directory,'photo.png'),Buffer.from([0x89,0x50,0x4e,0x47]));
    await createProject();installMonacoStub();
    const shown=():string|undefined=>window.eval('monacoStub.editor?.model?.getValue()') as string|undefined;
    const type=(value:string):void=>{window.eval(`monacoStub.editor.model.setValue(${JSON.stringify(value)})`);};
    const openTabs=()=>[...window.document.querySelectorAll('.file-editor [data-editor-file]')].map(tab=>tab.getAttribute('data-editor-file'));
    const dirtyDots=()=>window.document.querySelectorAll('.file-editor-tab .ui-dot').length;
    click('#files-toggle');await wait(()=>expect(element('[data-file-path="notes.md"]')).toBeTruthy());
    expect(element('#project-tab-editor').hidden).toBe(true);
    click('[data-file-path="notes.md"]');
    await wait(()=>expect(shown()).toBe('first\n'));
    expect(element('#project-tab-editor').hidden).toBe(false);expect(element('#project-tab-editor').getAttribute('aria-selected')).toBe('true');
    expect(element('#board').classList.contains('project-editor-board')).toBe(true);expect(element('#board .file-editor .file-editor-host').hidden).toBe(false);
    expect(window.eval('monacoStub.themes.at(-1).name')).toBe('aiws');expect(window.eval('monacoStub.options.theme')).toBe('aiws');
    expect(element<HTMLButtonElement>('[data-editor-save]').disabled).toBe(true);
    // The same file opens once; another file gets its own tab.
    click('[data-file-path="notes.md"]');expect(openTabs()).toEqual(['notes.md']);
    click('[data-file-path="other.txt"]');await wait(()=>expect(shown()).toBe('other'));expect(openTabs()).toEqual(['notes.md','other.txt']);
    click('[data-editor-file="notes.md"]');expect(shown()).toBe('first\n');
    // An edit marks the tab and the project tab; Ctrl+S writes it to the file.
    type('first\nmine\n');
    await wait(()=>expect(dirtyDots()).toBe(1));await wait(()=>expect(element('#project-tab-editor').querySelector('.ui-dot')).not.toBeNull());
    expect(element<HTMLButtonElement>('[data-editor-save]').disabled).toBe(false);expect(await onDisk()).toBe('first\n');
    element('.file-editor-host').dispatchEvent(new window.KeyboardEvent('keydown',{key:'s',ctrlKey:true,bubbles:true,cancelable:true}) as unknown as Event);
    await wait(async()=>expect(await onDisk()).toBe('first\nmine\n'));
    await wait(()=>expect(dirtyDots()).toBe(0));await wait(()=>expect(element('#project-tab-editor').querySelector('.ui-dot')).toBeNull());
    expect(await readFile(join(directory,'other.txt'),'utf8')).toBe('other');
    // A file changed on disk meanwhile is not overwritten: the dialog offers the disk version or an explicit overwrite.
    type('mine again');await writeFile(notes,'written by an agent');
    click('[data-editor-save]');
    await wait(()=>expect(element('#modal-title').textContent).toBe('Dosya diskte değişti'));assertModalShell();
    expect(await onDisk()).toBe('written by an agent');
    click('[data-confirm-alternative]');
    await wait(()=>expect(shown()).toBe('written by an agent'));await wait(()=>expect(dirtyDots()).toBe(0));expect(element('#modal').hasAttribute('open')).toBe(false);
    type('mine wins');await writeFile(notes,'agent again');
    click('[data-editor-save]');await wait(()=>{expect(element('#modal').hasAttribute('open')).toBe(true);expect(element('#modal-title').textContent).toBe('Dosya diskte değişti');});submit('#modal form');
    await wait(async()=>expect(await onDisk()).toBe('mine wins'));await wait(()=>expect(dirtyDots()).toBe(0));
    // Unsaved changes survive leaving the tab, and closing the file asks first.
    type('unsaved');await wait(()=>expect(dirtyDots()).toBe(1));
    click('#project-tab-board');expect(window.document.querySelector('#board .file-editor')).toBeNull();
    click('#project-tab-editor');expect(shown()).toBe('unsaved');
    click('[data-editor-close="notes.md"]');await wait(()=>{expect(element('#modal').hasAttribute('open')).toBe(true);expect(element('#modal-title').textContent).toBe('Değişiklikler kaydedilmedi');});
    click('#close-modal');await wait(()=>expect(element('#modal').hasAttribute('open')).toBe(false));
    expect(openTabs()).toEqual(['notes.md','other.txt']);expect(shown()).toBe('unsaved');
    click('[data-editor-close="notes.md"]');await wait(()=>expect(element('#modal').hasAttribute('open')).toBe(true));submit('#modal form');
    await wait(async()=>expect(await onDisk()).toBe('unsaved'));await wait(()=>expect(openTabs()).toEqual(['other.txt']));expect(shown()).toBe('other');
    // A file that is not text shows why instead of an editor.
    click('[data-file-path="image.bin"]');
    await wait(()=>expect(element('.file-editor-message').textContent).toContain('Bu dosya metin değil'));expect(element('.file-editor-host').hidden).toBe(true);expect(element('[data-editor-launch]')).toBeTruthy();
    // A picture is shown in the editor area instead of a text editor.
    click('[data-file-path="photo.png"]');
    await wait(()=>expect(element<HTMLImageElement>('.file-editor-preview img').getAttribute('src')).toBe(`data:image/png;base64,${Buffer.from([0x89,0x50,0x4e,0x47]).toString('base64')}`));
    expect(element('.file-editor-host').hidden).toBe(true);expect(element('.file-editor-message').hidden).toBe(true);
    // "New file" opens a name box inside the tree (no dialog), after the folders of the selected file's folder; Escape drops it.
    const box=()=>window.document.querySelector<HTMLInputElement>('.file-new-input');
    const press=(key:string)=>box()!.dispatchEvent(new window.KeyboardEvent('keydown',{key,bubbles:true,cancelable:true}) as unknown as Event);
    click('[data-files-new]');await wait(()=>expect(box()).toBeTruthy());
    expect(element('#modal').hasAttribute('open')).toBe(false);expect(window.document.activeElement).toBe(box());
    const around=box()!.closest('.file-row')!;expect(around.previousElementSibling!.getAttribute('data-file-type')).toBe('directory');expect(around.nextElementSibling!.getAttribute('data-file-type')).toBe('file');
    input('.file-new-input','dropped.txt');press('Escape');expect(box()).toBeNull();
    // From a collapsed folder's context menu the box opens inside it, the folder expands, and Enter creates, shows and opens the file.
    element('[data-file-path="docs"]').dispatchEvent(new window.MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:20,clientY:20}) as unknown as Event);
    [...window.document.querySelectorAll<HTMLButtonElement>('.file-context-menu button')].find(item=>item.textContent==='Yeni dosya…')!.click();
    await wait(()=>expect(box()).toBeTruthy());expect(element('[data-file-path="docs"]').getAttribute('aria-expanded')).toBe('true');
    expect(box()!.closest<HTMLElement>('.file-row')!.style.getPropertyValue('--depth')).toBe('1');await wait(()=>expect(window.document.activeElement).toBe(box()));
    input('.file-new-input','todo.ts');press('Enter');
    await wait(async()=>expect(await readFile(join(directory,'docs','todo.ts'),'utf8')).toBe(''));
    await wait(()=>expect(openTabs()).toContain('docs/todo.ts'));await wait(()=>expect(element('[data-file-path="docs/todo.ts"]').classList.contains('selected')).toBe(true));
    expect(box()).toBeNull();
    await expect(readFile(join(directory,'dropped.txt'),'utf8')).rejects.toThrow();
    // A refused name stays in the box with the reason; the selected file's folder is where the box opens.
    click('[data-files-new]');await wait(()=>expect(box()).toBeTruthy());expect(box()!.closest('.file-row')!.previousElementSibling).toBe(element('[data-file-path="docs"]'));
    input('.file-new-input','todo.ts');press('Enter');
    await wait(()=>expect(element('.file-new-error').textContent).toContain('already exists'));expect(element<HTMLElement>('.file-new-error').hidden).toBe(false);expect(box()).toBeTruthy();
    press('Escape');expect(box()).toBeNull();
    click('[data-editor-close="docs/todo.ts"]');click('[data-editor-close="photo.png"]');
    click('[data-editor-close="image.bin"]');click('[data-editor-close="other.txt"]');
    await wait(()=>expect(element('#project-tab-editor').hidden).toBe(true));expect(element('#project-tab-board').getAttribute('aria-selected')).toBe('true');
  });
  it('closes, copies, reveals and pins editor tabs from their context menu', async () => {
    for(const name of ['a.txt','b.txt','c.txt','d.txt'])await writeFile(join(directory,name),name);
    await createProject();installMonacoStub();
    const writeText=vi.fn().mockResolvedValue(undefined);Object.defineProperty(window.navigator,'clipboard',{configurable:true,value:{writeText}});
    const openTabs=()=>[...window.document.querySelectorAll('.file-editor [data-editor-file]')].map(tab=>tab.getAttribute('data-editor-file'));
    const menu=(path:string)=>{element(`[data-editor-file="${path}"]`).dispatchEvent(new window.MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:20,clientY:20}) as unknown as Event);
      return [...window.document.querySelectorAll<HTMLButtonElement>('.file-context-menu button')].map(button=>({label:button.textContent,disabled:button.disabled}));};
    const choose=(label:string)=>{const button=[...window.document.querySelectorAll<HTMLButtonElement>('.file-context-menu button')].find(item=>item.textContent===label);expect(button).toBeTruthy();button!.click();};
    click('#files-toggle');await wait(()=>expect(element('[data-file-path="d.txt"]')).toBeTruthy());
    for(const name of ['a.txt','b.txt','c.txt','d.txt']){click(`[data-file-path="${name}"]`);await wait(()=>expect(window.eval('monacoStub.editor?.model?.getValue()')).toBe(name));}
    expect(menu('d.txt')).toEqual([{label:'Kapat',disabled:false},{label:'Diğerlerini kapat',disabled:false},{label:'Sağdakileri kapat',disabled:true},{label:'Kaydedilenleri kapat',disabled:false},{label:'Tümünü kapat',disabled:false},
      {label:'Yolu kopyala',disabled:false},{label:'Göreli yolu kopyala',disabled:false},{label:"Dosya Gezgini'nde göster",disabled:false},{label:'Gezgin görünümünde göster',disabled:false},{label:'Sabitle',disabled:false},
      {label:'Sağa böl',disabled:false},{label:'Aşağı böl',disabled:false}]);
    expect(window.document.querySelectorAll('.file-context-menu [role=separator]')).toHaveLength(4);
    choose('Göreli yolu kopyala');await wait(()=>expect(writeText).toHaveBeenLastCalledWith('d.txt'));expect(window.document.querySelector('.file-context-menu')).toBeNull();
    menu('d.txt');choose('Yolu kopyala');await wait(()=>expect(writeText).toHaveBeenLastCalledWith(join(directory,'d.txt')));
    // A pinned tab moves to the front, keeps a pin button instead of close, and survives bulk closes.
    menu('c.txt');choose('Sabitle');expect(openTabs()).toEqual(['c.txt','a.txt','b.txt','d.txt']);
    expect(element('[data-editor-unpin="c.txt"]')).toBeTruthy();expect(window.document.querySelector('[data-editor-close="c.txt"]')).toBeNull();
    menu('a.txt');choose('Sağdakileri kapat');await wait(()=>expect(openTabs()).toEqual(['c.txt','a.txt']));
    menu('a.txt');choose('Diğerlerini kapat');expect(openTabs()).toEqual(['c.txt','a.txt']);
    // An unsaved tab is kept by "Close saved".
    click('[data-file-path="b.txt"]');await wait(()=>expect(openTabs()).toEqual(['c.txt','a.txt','b.txt']));await wait(()=>expect(window.eval('monacoStub.editor?.model?.getValue()')).toBe('b.txt'));
    window.eval('monacoStub.editor.model.setValue("changed")');await wait(()=>expect(window.document.querySelectorAll('.file-editor-tab .ui-dot')).toHaveLength(1));
    menu('a.txt');choose('Kaydedilenleri kapat');await wait(()=>expect(openTabs()).toEqual(['c.txt','b.txt']));
    // "Reveal in explorer view" selects the file in the files panel, opening the panel if needed.
    click('[data-files-close]');await wait(()=>expect(element('#files-panel').hidden).toBe(true));
    menu('c.txt');choose('Gezgin görünümünde göster');await wait(()=>expect(element('[data-file-path="c.txt"]').classList.contains('selected')).toBe(true));expect(element('#files-panel').hidden).toBe(false);
    menu('c.txt');choose('Sabitlemeyi kaldır');expect(element('[data-editor-close="c.txt"]')).toBeTruthy();
    // "Close all" still asks about unsaved changes; cancelling keeps the file open.
    menu('c.txt');choose('Tümünü kapat');await wait(()=>expect(element('#modal-title').textContent).toBe('Değişiklikler kaydedilmedi'));
    click('#close-modal');await wait(()=>expect(openTabs()).toEqual(['b.txt']));expect(await readFile(join(directory,'b.txt'),'utf8')).toBe('b.txt');
  });
  it('keeps split layout trees normalized when panes are inserted, removed, swapped and parsed', () => {
    const layout=(code:string)=>window.eval(`(()=>{const {insert,remove,swap,parse,grid,ids}=AIWSUI.splitLayout;return ${code};})()`);
    expect(layout(`insert(null,'a',null,'right')`)).toEqual({id:'a'});
    expect(layout(`insert({id:'a'},'b','a','left')`)).toEqual({dir:'row',children:[{id:'b'},{id:'a'}],sizes:[.5,.5]});
    // A pane put beside one in a split of the same direction shares that pane's space; along the whole tree it gets an equal share.
    expect(layout(`insert({dir:'row',children:[{id:'a'},{id:'b'}],sizes:[.5,.5]},'c','b','right')`)).toEqual({dir:'row',children:[{id:'a'},{id:'b'},{id:'c'}],sizes:[.5,.25,.25]});
    expect(layout(`insert({dir:'row',children:[{id:'a'},{id:'b'}],sizes:[.5,.5]},'c',null,'bottom')`)).toEqual({dir:'column',children:[{dir:'row',children:[{id:'a'},{id:'b'}],sizes:[.5,.5]},{id:'c'}],sizes:[.5,.5]});
    expect(layout(`insert({dir:'row',children:[{id:'a'},{id:'b'}],sizes:[.5,.5]},'c','a','top')`)).toEqual({dir:'row',children:[{dir:'column',children:[{id:'c'},{id:'a'}],sizes:[.5,.5]},{id:'b'}],sizes:[.5,.5]});
    // Removing a pane unwraps its split and gives its space back.
    expect(layout(`remove({dir:'row',children:[{dir:'column',children:[{id:'c'},{id:'a'}],sizes:[.5,.5]},{id:'b'}],sizes:[.6,.4]},'c')`)).toEqual({dir:'row',children:[{id:'a'},{id:'b'}],sizes:[.6,.4]});
    expect(layout(`remove({dir:'row',children:[{id:'a'},{id:'b'},{id:'c'}],sizes:[.5,.25,.25]},'b')`)).toEqual({dir:'row',children:[{id:'a'},{id:'c'}],sizes:[2/3,1/3]});
    expect(layout(`remove({id:'a'},'a')`)).toBeNull();
    expect(layout(`swap({dir:'row',children:[{id:'a'},{id:'b'}],sizes:[.5,.5]},'a','b')`)).toEqual({dir:'row',children:[{id:'b'},{id:'a'}],sizes:[.5,.5]});
    // A saved tree is read defensively: unknown shapes, repeated panes and bad sizes are dropped.
    expect(layout(`parse({dir:'row',children:[{id:'a'},{id:'a'},{dir:'diagonal',children:[]},{id:7},{id:'b'}],sizes:[1,1,1,1,-3]})`)).toEqual({dir:'row',children:[{id:'a'},{id:'b'}],sizes:[.5,.5]});
    expect(layout(`parse('nonsense')`)).toBeNull();
    expect(layout(`ids(grid(['a','b','c','d','e']))`)).toEqual(['a','b','c','d','e']);expect(layout(`grid(['a','b','c']).dir`)).toBe('column');
  });
  it('splits editor tabs into groups by dragging and from the keyboard, resizes and closes splits, and restores the groups after a reload', async () => {
    for(const name of ['a.txt','b.txt','c.txt'])await writeFile(join(directory,name),name);
    await createProject();installMonacoStub();const project=server.service.snapshot().projects[0]!;
    const groups=()=>[...window.document.querySelectorAll('.file-editor-group')].map(group=>[...group.querySelectorAll('[data-editor-file]')].map(tab=>tab.getAttribute('data-editor-file')));
    const saved=()=>JSON.parse(window.localStorage.getItem('aiws.editor-layout.'+project.id)||'null');
    const box=(left:number,top:number,width:number,height:number)=>()=>({left,top,width,height,right:left+width,bottom:top+height,x:left,y:top,toJSON(){}}) as DOMRect;
    // A tab dragged by its title past a few pixels previews its drop; the pointer is over whatever under(x, y) returns.
    const dragTab=(group:number,path:string,points:Array<[number,number]>,under:(x:number,y:number)=>Element|null)=>{
      const tab=window.document.querySelectorAll('.file-editor-group')[group]!.querySelector(`[data-editor-file="${path}"]`)!;
      const elementFromPoint=vi.spyOn(window.document,'elementFromPoint').mockImplementation(under as never);
      const fire=(type:string,[clientX,clientY]:[number,number])=>tab.dispatchEvent(new window.PointerEvent(type,{pointerId:5,button:0,clientX,clientY,bubbles:true,cancelable:true}) as unknown as Event);
      fire('pointerdown',points[0]!);for(const point of points.slice(1))fire('pointermove',point);
      const preview={hidden:element<HTMLElement>('.split-drop').hidden,side:element('.split-drop').getAttribute('data-side')};
      // The browser follows the release with a click, which the drag swallows.
      fire('pointerup',points.at(-1)!);tab.dispatchEvent(new window.MouseEvent('click',{bubbles:true,cancelable:true}) as unknown as Event);elementFromPoint.mockRestore();return preview;
    };
    click('#files-toggle');await wait(()=>expect(element('[data-file-path="c.txt"]')).toBeTruthy());
    for(const name of ['a.txt','b.txt']){click(`[data-file-path="${name}"]`);await wait(()=>expect(window.eval('monacoStub.editor?.model?.getValue()')).toBe(name));}
    expect(groups()).toEqual([['a.txt','b.txt']]);expect(window.document.querySelector('.file-editor > .split')).toBeNull();
    // Dropping b.txt's tab on the right half of the editor opens it in a new group beside the first, with its own editor.
    const body=element('.file-editor-group .file-editor-body');body.getBoundingClientRect=box(0,40,1000,600);
    expect(dragTab(0,'b.txt',[[300,18],[500,200],[900,300]],()=>body.querySelector('.file-editor-host'))).toEqual({hidden:false,side:'right'});
    expect(element<HTMLElement>('.split-drop').hidden).toBe(true);
    expect(groups()).toEqual([['a.txt'],['b.txt']]);expect(element('.file-editor > .split').classList.contains('split-row')).toBe(true);
    expect(window.eval('monacoStub.editors.length')).toBe(2);expect(window.eval('monacoStub.editors[0].model.getValue()')).toBe('a.txt');expect(window.eval('monacoStub.editors[1].model.getValue()')).toBe('b.txt');
    expect(element('.file-editor-group:last-child').classList.contains('focused')).toBe(true);expect(element('.file-editor-group:last-child').getAttribute('aria-label')).toBe('Editör grubu 2');
    expect(saved()).toMatchObject({layout:{dir:'row',children:[{id:'g1'},{id:'g2'}],sizes:[.5,.5]},groups:{g1:{files:['a.txt'],active:'a.txt'},g2:{files:['b.txt'],active:'b.txt'}},active:'g2'});
    // A tab cannot split away from a group it is alone in, and dropping a tab on its own group changes nothing.
    const second=window.document.querySelectorAll<HTMLElement>('.file-editor-group .file-editor-body')[1]!;second.getBoundingClientRect=box(500,40,500,600);
    expect(dragTab(1,'b.txt',[[600,18],[700,200],[950,300]],()=>second.querySelector('.file-editor-host')).hidden).toBe(true);expect(groups()).toEqual([['a.txt'],['b.txt']]);
    // The divider between groups moves with the arrow keys and keeps its place.
    const divider=element('.file-editor > .split > .split-resizer');expect(divider.getAttribute('role')).toBe('separator');expect(divider.getAttribute('tabindex')).toBe('0');
    divider.dispatchEvent(new window.KeyboardEvent('keydown',{key:'ArrowRight',bubbles:true,cancelable:true}) as unknown as Event);
    expect(saved().layout.sizes[0]).toBeCloseTo(.55);expect(element('.file-editor-group').style.flex).toMatch(/^5500 1 0/);
    // "Split down" in the tab menu shows the same file in a new group under its own; both tabs share one model.
    element('.file-editor-group [data-editor-file="a.txt"]').dispatchEvent(new window.MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:20,clientY:20}) as unknown as Event);
    [...window.document.querySelectorAll<HTMLButtonElement>('.file-context-menu button')].find(item=>item.textContent==='Aşağı böl')!.click();
    expect(groups()).toEqual([['a.txt'],['a.txt'],['b.txt']]);expect(element('.file-editor > .split-row > .split-column')).toBeTruthy();
    window.eval('monacoStub.editor.model.setValue("shared edit")');
    await wait(()=>expect(window.document.querySelectorAll('.file-editor-tab .ui-dot')).toHaveLength(2));expect(window.eval('monacoStub.editors[0].model.getValue()')).toBe('shared edit');
    // Closing a tab whose file stays open in another group asks nothing; the empty group closes and its editor is released.
    click('.file-editor-group:nth-child(3) [data-editor-close="a.txt"]');
    expect(window.document.querySelector('#modal[open]')).toBeNull();expect(groups()).toEqual([['a.txt'],['b.txt']]);expect(window.eval('monacoStub.editors[2].disposed')).toBe(true);
    // A file opened from the explorer goes into the focused group.
    element('.file-editor-group [data-editor-file="a.txt"]').dispatchEvent(new window.FocusEvent('focusin',{bubbles:true}) as unknown as Event);
    click('[data-file-path="c.txt"]');await wait(()=>expect(groups()).toEqual([['a.txt','c.txt'],['b.txt']]));
    // Dropping a tab on another group's tab strip moves it there; the group it left closes.
    const strip=element('.file-editor-group .file-editor-tabs');
    expect(dragTab(1,'b.txt',[[600,18],[400,20],[200,18]],()=>strip).side).toBe('center');
    expect(groups()).toEqual([['a.txt','c.txt','b.txt']]);expect(window.document.querySelector('.file-editor > .split')).toBeNull();
    // Ctrl+\ splits the shown file to the right.
    element('.file-editor-host').dispatchEvent(new window.KeyboardEvent('keydown',{key:'\\',ctrlKey:true,bubbles:true,cancelable:true}) as unknown as Event);
    expect(groups()).toEqual([['a.txt','c.txt','b.txt'],['b.txt']]);
    // A reload brings the groups and their files back; a file deleted meanwhile is left out, and the unsaved edit is gone.
    const kept=Object.fromEntries(['aiws.editor-layout.'+project.id,'aiws.project-tab.'+project.id].map(key=>[key,window.localStorage.getItem(key)!]));
    expect(kept['aiws.project-tab.'+project.id]).toBe('editor');
    await rm(join(directory,'c.txt'));
    await closeWindow(window,pageIdle);await mountRenderer(kept,installMonacoStub);
    await wait(()=>expect(groups()).toEqual([['a.txt','b.txt'],['b.txt']]));
    await wait(()=>expect(window.eval('monacoStub.editors.map(editor=>editor.model?.getValue())')).toEqual(['b.txt','b.txt']));
    expect(element('#project-tab-editor').getAttribute('aria-selected')).toBe('true');expect(element('.file-editor > .split').classList.contains('split-row')).toBe(true);
    expect(saved().groups.g1.files).toEqual(['a.txt','b.txt']);
    // Closing every tab closes the editor and forgets its layout.
    click('.file-editor-group:last-child [data-editor-close="b.txt"]');expect(groups()).toEqual([['a.txt','b.txt']]);
    click('[data-editor-close="b.txt"]');click('[data-editor-close="a.txt"]');
    await wait(()=>expect(element('#project-tab-editor').hidden).toBe(true));expect(saved()).toBeNull();
  });
  it('applies theme syntax rules and resolves file languages in the editor', async () => {
    await writeFile(join(directory,'app.ts'),'const count: number = 42;\n');
    await writeFile(join(directory,'Cargo.toml'),'[package]\nname = "aiws"\n');
    await writeFile(join(directory,'.env.local'),'API_KEY=secret\n');
    await writeFile(join(directory,'Dockerfile.control'),'FROM node:20\n');
    await writeFile(join(directory,'tsconfig.jsonc'),'{ /* comment */ "strict": true }\n');
    await writeFile(join(directory,'App.vue'),'<template><div/></template>\n');
    await writeFile(join(directory,'Makefile'),'all:\n\techo ok\n');
    await writeFile(join(directory,'changes.diff'),'@@ -1 +1 @@\n-old\n+new\n');
    await writeFile(join(directory,'.gitignore'),'dist/\n');
    await writeFile(join(directory,'run-tool'),'#!/usr/bin/env python3\nprint("hi")\n');
    const style=window.document.createElement('style');
    style.textContent=await readFile(new URL('../styles.css',import.meta.url),'utf8');
    window.document.head.append(style);
    await createProject();installMonacoStub();
    click('#files-toggle');await wait(()=>expect(element('[data-file-path="app.ts"]')).toBeTruthy());
    const openAndLanguage=async(name:string):Promise<string|undefined>=>{
      click(`[data-file-path="${name}"]`);
      await wait(()=>expect(window.eval('monacoStub.editor?.model?.uri')).toContain(name));
      return window.eval('monacoStub.editor?.model?.language') as string|undefined;
    };
    // Built-in and registered Monaco languages let Monaco resolve from the URI; aliases and shebangs pass an explicit language id.
    expect(await openAndLanguage('app.ts')).toBeUndefined();
    expect(await openAndLanguage('Cargo.toml')).toBeUndefined();
    expect(await openAndLanguage('.env.local')).toBeUndefined();
    expect(await openAndLanguage('Makefile')).toBeUndefined();
    expect(await openAndLanguage('changes.diff')).toBeUndefined();
    expect(await openAndLanguage('Dockerfile.control')).toBe('dockerfile');
    expect(await openAndLanguage('tsconfig.jsonc')).toBe('json');
    expect(await openAndLanguage('App.vue')).toBe('html');
    expect(await openAndLanguage('.gitignore')).toBe('ini');
    expect(await openAndLanguage('run-tool')).toBe('python');
    // Custom Monarch tokenizers and language definitions are registered once for the extra formats.
    expect(window.eval('Object.keys(monacoStub.tokenizers).sort()')).toEqual(['diff','dotenv','makefile','toml']);
    expect(window.eval('monacoStub.registered.filter(lang=>["diff","dotenv","makefile","toml"].includes(lang.id)).map(lang=>lang.id).sort()')).toEqual(['diff','dotenv','makefile','toml']);
    // The Monaco theme carries syntax rules derived from styles.css and updates when switching themes.
    const ruleMap=()=>Object.fromEntries((window.eval('monacoStub.themes.at(-1).rules') as Array<{token:string;foreground:string;fontStyle?:string}>).map(rule=>[rule.token,rule]));
    const startedLight=window.document.documentElement.dataset.theme==='light';
    const firstTheme=window.eval('monacoStub.themes.at(-1)') as {base:string;rules:Array<{token:string;foreground:string}>};
    expect(firstTheme.base).toBe(startedLight?'vs':'vs-dark');
    const firstRules=ruleMap();
    expect(firstRules.comment?.fontStyle).toBe('italic');
    expect(firstRules.keyword?.foreground).toMatch(/^[0-9a-f]{6}$/);
    expect(firstRules.string?.foreground).toMatch(/^[0-9a-f]{6}$/);
    expect(firstRules.number?.foreground).toMatch(/^[0-9a-f]{6}$/);
    expect(firstRules.type?.foreground).toMatch(/^[0-9a-f]{6}$/);
    const themesBefore=window.eval('monacoStub.themes.length') as number;
    click('#theme-button');
    await wait(()=>expect(window.eval('monacoStub.themes.length')).toBeGreaterThan(themesBefore));
    const toggledTheme=window.eval('monacoStub.themes.at(-1)') as {base:string;rules:Array<{token:string;foreground:string}>};
    expect(toggledTheme.base).toBe(startedLight?'vs-dark':'vs');
    const toggledRules=ruleMap();
    expect(toggledRules.keyword?.foreground).toMatch(/^[0-9a-f]{6}$/);
    expect(toggledRules.keyword?.foreground).not.toBe(firstRules.keyword?.foreground);
    expect(toggledRules.string?.foreground).not.toBe(firstRules.string?.foreground);
  });
  it('shows project files in a right-hand panel as a tree with path and open actions in the context menu', async () => {
    await mkdir(join(directory,'src','nested'),{recursive:true});await writeFile(join(directory,'src','nested','deep.txt'),'x');await writeFile(join(directory,'README.md'),'x');
    await createProject();const project=server.service.snapshot().projects[0]!;
    expect(element('#files-panel').hidden).toBe(true);expect(element('#files-toggle').hidden).toBe(false);
    click('#files-toggle');
    await wait(()=>expect(element('[data-file-path="src"]').getAttribute('aria-expanded')).toBe('false'));
    expect(element('#files-panel').hidden).toBe(false);expect(element('#files-toggle').getAttribute('aria-expanded')).toBe('true');
    expect(element('.app-shell').classList.contains('files-open')).toBe(true);expect(element('[data-file-path="README.md"]').getAttribute('draggable')).toBe('true');
    const names=[...window.document.querySelectorAll('.project-files-tree [role=treeitem]')].map(row=>row.getAttribute('data-file-path'));
    expect(names.indexOf('src')).toBeLessThan(names.indexOf('README.md'));
    click('[data-file-path="src"]');await wait(()=>expect(element('[data-file-path="src/nested"]')).toBeTruthy());
    click('[data-file-path="src/nested"]');await wait(()=>expect(element('[data-file-path="src/nested/deep.txt"]').getAttribute('aria-level')).toBe('3'));
    click('[data-file-path="src/nested/deep.txt"]');expect(element('[data-file-path="src/nested/deep.txt"]').classList.contains('selected')).toBe(true);expect(window.document.querySelector('#modal[open]')).toBeNull();
    element('[data-file-path="src/nested/deep.txt"]').dispatchEvent(new window.MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:20,clientY:20}) as unknown as Event);
    expect([...window.document.querySelectorAll('.file-context-menu button')].map(button=>button.textContent)).toEqual(['Varsayılan programla aç',"Dosya Gezgini'nde göster",'Yeni dosya…','Yolu kopyala','Göreli yolu kopyala']);
    window.document.body.dispatchEvent(new window.Event('pointerdown',{bubbles:true}) as unknown as Event);expect(window.document.querySelector('.file-context-menu')).toBeNull();
    element('[data-file-path="src"]').dispatchEvent(new window.MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:20,clientY:20}) as unknown as Event);
    expect([...window.document.querySelectorAll('.file-context-menu button')].map(button=>button.textContent)).toEqual(["Dosya Gezgini'nde göster",'Yeni dosya…','Yolu kopyala','Göreli yolu kopyala']);
    window.document.body.dispatchEvent(new window.Event('pointerdown',{bubbles:true}) as unknown as Event);
    element(`[data-project="${project.id}"]`).dispatchEvent(new window.MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:20,clientY:20}) as unknown as Event);
    expect([...window.document.querySelectorAll('.file-context-menu button')].map(button=>button.textContent)).toEqual(["Dosya Gezgini'nde göster",'Arşive taşı','Çalışma alanına taşı…','Proje yolunu kopyala']);
    window.document.body.dispatchEvent(new window.Event('pointerdown',{bubbles:true}) as unknown as Event);
    await expect(window.eval(`api('/projects/${project.id}/files?path=..')`)).rejects.toThrow(/inside the project/);
    click('[data-files-collapse]');expect(window.document.querySelector('[data-file-path="src/nested"]')).toBeNull();
    click('#create-task');await wait(()=>expect(element('#modal').hasAttribute('open')).toBe(true));
    await wait(()=>expect(element('#files-panel').parentElement?.id).toBe('modal'));expect(element('#files-panel').classList.contains('floating')).toBe(true);
    const css=await uiStyleSource();expect(css).toContain('.app-shell.files-open~#modal.task-editor-modal{inset:0 var(--files-panel-width) 0 0;margin:auto;');expect(css).not.toContain('margin-right:calc(var(--files-panel-width) + 24px)');
    // A question asked over the task form covers the panel; the form gets it back afterwards.
    const answer=window.eval("confirmModal('Soru','Mesaj')") as unknown as Promise<unknown>;
    await wait(()=>expect(element('#files-panel').parentElement?.classList.contains('app-shell')).toBe(true));expect(element('#modal').hasAttribute('open')).toBe(true);
    click('#modal [data-action="close-modal"]');expect(await answer).toBe(false);
    await wait(()=>expect(element('#files-panel').parentElement?.id).toBe('modal'));
    element<HTMLButtonElement>('#close-modal').click();
    await wait(()=>expect(element('#files-panel').parentElement?.classList.contains('app-shell')).toBe(true));
    click('[data-files-close]');expect(element('#files-panel').hidden).toBe(true);expect(element('.app-shell').classList.contains('files-open')).toBe(false);
  });
  it('filters project files by part of their name and shows created, renamed and deleted files without a refresh', async () => {
    await mkdir(join(directory,'src','nested'),{recursive:true});await writeFile(join(directory,'src','nested','deep-report.txt'),'x');await writeFile(join(directory,'README.md'),'x');
    await createProject();click('#files-toggle');
    await wait(()=>expect(element('[data-file-path="src"]')).toBeTruthy());
    expect(element<HTMLInputElement>('[data-files-search]').getAttribute('aria-label')).toBe('Dosyaları ada göre ara');
    // A partial name lists the matching files of every folder, each with the folder that holds it.
    edit('[data-files-search]','report');
    await wait(()=>expect([...window.document.querySelectorAll('.project-files-tree [role=treeitem]')].map(row=>row.getAttribute('data-file-path'))).toEqual(['src/nested/deep-report.txt']));
    expect(element('[data-file-path="src/nested/deep-report.txt"] .file-location').textContent).toBe('src/nested');
    // The results never take the focus from the search field, so typing goes on.
    element<HTMLInputElement>('[data-files-search]').focus();edit('[data-files-search]','repor');
    await wait(()=>expect(element('[data-file-path="src/nested/deep-report.txt"]')).toBeTruthy());
    expect(window.document.activeElement).toBe(element('[data-files-search]'));
    // Keystrokes in quick succession make one search, and the newest text decides the results.
    edit('[data-files-search]','READ');edit('[data-files-search]','report');
    await new Promise(resolve=>setTimeout(resolve,300));
    expect([...window.document.querySelectorAll('.project-files-tree [role=treeitem]')].map(row=>row.getAttribute('data-file-path'))).toEqual(['src/nested/deep-report.txt']);
    expect(window.document.activeElement).toBe(element('[data-files-search]'));
    // A file created while searching appears in the results.
    await writeFile(join(directory,'weekly-report.md'),'x');
    await wait(()=>expect(element('[data-file-path="weekly-report.md"]')).toBeTruthy());
    edit('[data-files-search]','nothing-matches-this');
    await wait(()=>expect(element('.project-files-tree .file-message').textContent).toBe('Eşleşen dosya yok'));
    // Escape clears the search and brings the tree back.
    edit('[data-files-search]','repo');element('[data-files-search]').dispatchEvent(new window.KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}) as unknown as Event);
    await wait(()=>expect(element('[data-file-path="src"]').getAttribute('aria-expanded')).toBe('false'));expect(element<HTMLInputElement>('[data-files-search]').value).toBe('');
    // The open folders follow the file system: creating, renaming and deleting needs no refresh.
    click('[data-file-path="src"]');await wait(()=>expect(element('[data-file-path="src/nested"]')).toBeTruthy());
    await writeFile(join(directory,'src','added.ts'),'x');
    await wait(()=>expect(element('[data-file-path="src/added.ts"]')).toBeTruthy());
    await rename(join(directory,'README.md'),join(directory,'GUIDE.md'));
    await wait(()=>{expect(element('[data-file-path="GUIDE.md"]')).toBeTruthy();expect(window.document.querySelector('[data-file-path="README.md"]')).toBeNull();});
    await rm(join(directory,'src','added.ts'));
    await wait(()=>expect(window.document.querySelector('[data-file-path="src/added.ts"]')).toBeNull());
  });
  it('updates Git merge badges from live tasks despite a stale Git snapshot', async () => {
    await createProject(); await createTask('Merge work');
    const task = server.service.store.state.tasks[0]!;
    const snapshot = { id: task.id, title: task.title, status: 'review', merging: true };
    const live = (fields: object) => window.eval(`applyState({tasks:${JSON.stringify([{ ...task, status: 'review', ...fields }])}})`);
    const merging = () => badge().includes('AI merge ediyor');
    const badge = () => window.eval(`gitTaskLink(${JSON.stringify(snapshot)})`);
    live({ worktree: { mergeRequested: true } });
    expect(merging()).toBe(true); expect(badge()).toContain('AI merge ediyor');
    live({ worktree: {} });
    expect(merging()).toBe(false); expect(badge()).not.toContain('AI merge ediyor');
    live({ status: 'done', worktree: { mergeRequested: true } });
    expect(merging()).toBe(false);
    live({ worktree: { mergeRequested: true, mergedSha: 'abc' } });
    expect(merging()).toBe(false);
    live({ status: 'running', queuedContinuation: { mergeRecovery: true } });
    expect(merging()).toBe(true);
    live({ status: 'failed', worktree: { mergeRequested: true } });
    expect(merging()).toBe(false); expect(badge()).toContain('AI conflicti çözemedi');
  });
  it('shows the project Git state in the footer and merges a branch into main from the Git panel', async () => {
    const git = (...args: string[]) => execFileSync('git', args, { cwd: directory, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    git('init', '-b', 'main'); git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@localhost');
    // The control data lives in this folder; ignoring it leaves the commit below only the note.
    await writeFile(join(directory, 'base.txt'), 'base\n'); await writeFile(join(directory, '.gitignore'), 'data/\n'); git('add', 'base.txt', '.gitignore'); git('commit', '-m', 'Initial');
    git('switch', '-c', 'feature'); await writeFile(join(directory, 'feature.txt'), 'feature\n'); git('add', 'feature.txt'); git('commit', '-m', 'Add feature'); git('switch', 'main'); git('branch', 'spare');
    expect(element('#git-status').hidden).toBe(true);
    await createProject();
    await wait(() => expect(element('#git-status').hidden).toBe(false));
    // Git is read in the background, so the chip names the branch before the panel opens.
    await wait(() => expect(element('#git-status-label').textContent).toContain('main'));
    await writeFile(join(directory, 'note.txt'), 'note\n');
    const base = window.fetch;
    let reads = 0;
    window.fetch = async (path, init) => {
      if (String(path).endsWith('/git') && ++reads === 1) throw new TypeError('Failed to fetch');
      return base(path, init);
    };
    click('#git-status');
    await wait(() => expect(reads).toBe(2));
    window.fetch = base;
    expect(element('#git-panel').hidden).toBe(false); expect(element('#git-status').getAttribute('aria-expanded')).toBe('true');
    // The commit tab comes first and commits every change with the summary and description.
    await wait(() => expect(element('#git-panel .git-summary').textContent).toContain('1 commitlenmemiş değişiklik'));
    expect(element('[data-git-tab="commit"]').getAttribute('aria-selected')).toBe('true');
    typeDraft('[data-git-commit-form] [name="summary"]', 'Add note');
    window.eval('renderGit()');
    expect(element<HTMLInputElement>('[data-git-commit-form] [name="summary"]').value).toBe('Add note');
    typeDraft('[data-git-commit-form] [name="description"]', 'Longer body');
    submit('[data-git-commit-form]');
    await wait(() => expect(element('#git-panel .git-summary').textContent).toContain('çalışma alanı temiz'));
    expect(git('log', '-1', '--format=%s|%b')).toBe('Add note|Longer body');
    expect(element<HTMLInputElement>('[data-git-commit-form] [name="summary"]').value).toBe('');
    // The newest commits of HEAD are listed under the form.
    await wait(() => expect(element('#git-panel .git-group').textContent).toContain('Add note'));
    expect(element('#git-panel .git-group').textContent).toContain('Initial');
    click('[data-git-tab="branches"]');
    await wait(() => expect(element('#git-panel').textContent).toContain('Add feature'));
    expect(element('#git-status-label').textContent).toContain('main');
    expect(element('#git-panel').textContent).toContain('main: +1 / −1');
    expect(element('#git-panel').textContent).toContain('uzak depo yok');
    expect(window.document.querySelector('[data-git-merge="feature"]')).toBeNull();
    click('[data-git-menu="branch:spare"]');
    click('[data-git-delete="branch:spare"]');
    expect(element('[data-git-delete="branch:spare"]').textContent).toBe('Onayla: sil');
    click('[data-git-delete="branch:spare"]');
    await wait(() => expect(git('branch', '--list', 'spare')).toBe(''));
    await wait(() => expect(window.document.querySelector('[data-git-menu="branch:spare"]')).toBeNull());
    click('[data-git-menu="branch:feature"]');
    click('[data-git-merge="feature"]');
    expect(element('[data-git-merge="feature"]').textContent).toBe('Onayla: merge et ve sil');
    expect(git('branch', '--list', 'feature')).toContain('feature');
    click('[data-git-merge="feature"]');
    await wait(() => expect(element('#git-panel .git-result').textContent).toContain("main'e merge edildi ve silindi."));
    expect(git('branch', '--list', 'feature')).toBe('');
    expect(await readFile(join(directory, 'feature.txt'), 'utf8')).toContain('feature');
    await wait(() => expect(window.document.querySelector('[data-git-merge="feature"]')).toBeNull());
    click('[data-git-tab="worktrees"]');
    expect(element('#git-panel').textContent).toContain('ana depo');
    // Task folders are a group of the worktree tab, not a tab of their own.
    expect(window.document.querySelector('[data-git-tab="folders"]')).toBeNull();
    expect(element('#git-panel').textContent).toContain('Worktree klasörleri');
    click('[data-git-command="push"]');
    await wait(() => expect(element('#git-panel .git-result').textContent).toContain('no remote'));
    window.document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }) as unknown as Event);
    expect(element('#git-panel').hidden).toBe(true);
  });
  it('shows the current Git task title and opens its task from the summary and branch list', async () => {
    const git = (...args: string[]) => execFileSync('git', args, { cwd: directory, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    git('init', '-b', 'main'); git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@localhost');
    await writeFile(join(directory, 'base.txt'), 'base\n'); git('add', 'base.txt'); git('commit', '-m', 'Initial');
    await createProject();
    const project = server.service.snapshot().projects[0]!;
    const task = server.service.createTask({ projectId: project.id, title: 'Git <task> & title' });
    const branch = `aiws/${task.id}`;
    git('switch', '-c', branch);
    await wait(() => expect(window.document.querySelector(`[data-open-task="${task.id}"]`)).not.toBeNull());
    click('#git-status');
    await wait(() => expect(element('.git-summary [data-git-task]').textContent).toContain(task.title));
    expect(element('#git-status-label').textContent).toContain(branch);
    expect(element('#git-status').title).toBe(task.title);
    expect(element('.git-summary').textContent).not.toContain(branch);
    expect(window.document.querySelector('.git-summary task')).toBeNull();

    // A stale Git overview must use the latest task title from live state.
    window.eval(`applyState({tasks:${JSON.stringify([{ ...task, title: 'Renamed Git task' }])}});renderGit()`);
    expect(element('.git-summary [data-git-task]').textContent).toContain('Renamed Git task');
    expect(element('#git-status').title).toBe('Renamed Git task');
    click('.git-summary [data-git-task]');
    expect(element('#git-panel').hidden).toBe(true);
    expect(element('#task-panel').hidden).toBe(false);
    expect(window.eval('selectedTaskId')).toBe(task.id);
    click('#close-panel');
    click('#git-status');
    await wait(() => expect(window.document.querySelector('[data-git-tab="branches"]')).not.toBeNull());
    click('[data-git-tab="branches"]');
    await wait(() => expect(window.document.querySelector('.git-row [data-git-task]')).not.toBeNull());
    click('.git-row [data-git-task]');
    expect(element('#task-panel').hidden).toBe(false);
    expect(window.eval('selectedTaskId')).toBe(task.id);

    click('#close-panel');
    git('switch', 'main');
    click('#git-status');
    await wait(() => expect(element('.git-summary strong').textContent).toBe('main'));
    expect(element('#git-status-label').textContent).toContain('main');
    expect(window.document.querySelector('.git-summary [data-git-task]')).toBeNull();
  });
  it('merges every branch from the Git panel and lists uncommitted changes in the side panel', async () => {
    const git = (...args: string[]) => execFileSync('git', args, { cwd: directory, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    git('init', '-b', 'main'); git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@localhost');
    await writeFile(join(directory, 'base.txt'), 'base\n'); git('add', 'base.txt'); git('commit', '-m', 'Initial');
    for (const name of ['one', 'two']) { git('switch', '-c', `feature-${name}`); await writeFile(join(directory, `${name}.txt`), `${name}\n`); git('add', `${name}.txt`); git('commit', '-m', `Add ${name}`); git('switch', 'main'); }
    await createProject();
    click('#git-status');
    await wait(() => expect(window.document.querySelector('[data-git-tab="branches"]')).not.toBeNull());
    click('[data-git-tab="branches"]');
    await wait(() => expect(element('#git-panel').textContent).toContain('Add two'));
    click('[data-git-merge-all]');
    expect(element('[data-git-merge-all]').textContent).toBe("Onayla: 2 branch'i merge et ve sil");
    click('[data-git-merge-all]');
    await wait(() => expect(window.document.querySelectorAll('#git-panel .git-batch .git-result[data-tone="done"]')).toHaveLength(2));
    expect(git('branch', '--list', 'feature-*')).toBe('');
    await writeFile(join(directory, 'base.txt'), 'changed\n');
    click('[data-git-refresh]');
    await wait(() => expect(element('.git-changes-link').textContent).toContain('+1'));
    click('.git-changes-link');
    // The Git panel stays open beside the changes list.
    expect(element('#git-panel').hidden).toBe(false);
    const side = element('#agent-child-panel');
    expect(side.hidden).toBe(false); expect(side.dataset.view).toBe('changes'); expect(side.style.getPropertyValue('--child-panel-right')).toBe('0px');
    await wait(() => expect(element('#child-changes-host [data-change-path="base.txt"] .file-change').textContent).toBe('M'));
    expect(element('#child-agent-title').textContent).toBe('Değişiklikler · main');
    element('#close-child-agent').dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }) as unknown as Event);
    expect(side.hidden).toBe(true);
  });
  it('shows a changes tab for a task branch and lists its files in the side panel beside the task', async () => {
    const git = (...args: string[]) => execFileSync('git', args, { cwd: directory, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    git('init', '-b', 'main'); git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@localhost');
    await writeFile(join(directory, 'base.txt'), 'base\n'); git('add', 'base.txt'); git('commit', '-m', 'Initial');
    git('switch', '-c', 'task-work'); await mkdir(join(directory, 'src')); await writeFile(join(directory, 'src', 'work.txt'), 'work\n'); git('add', 'src/work.txt'); git('commit', '-m', 'Work'); git('switch', 'main');
    await createProject(); await createTask('Branch work');
    Object.assign(server.service.store.state.tasks[0]!, { taskBranch: 'task-work' }); broadcastEdits();
    if (element('#task-panel').hidden) click('.task-card');
    await wait(() => expect(element('#task-panel .detail-tabs [data-open-changes]').textContent).toBe('Değişiklikler 1'));
    click('[data-open-changes]');
    const side = element('#agent-child-panel');
    expect(side.hidden).toBe(false); expect(side.dataset.view).toBe('changes');
    expect(side.style.getPropertyValue('--child-panel-right')).toBe(element('#task-panel').style.getPropertyValue('--task-panel-width'));
    await wait(() => expect(element('#child-changes-host [data-change-path="src/work.txt"] .file-change').textContent).toBe('A'));
    expect(element('#child-changes-host .changes-summary').textContent).toContain("task-work · main'e göre");
    const workspace = element('#task-panel').parentElement!;
    Object.defineProperty(window, 'innerWidth', { value: 1400, configurable: true });
    for (const area of [1200, 936, 900, 680, 1200]) {
      Object.defineProperty(workspace, 'clientWidth', { value: area, configurable: true });
      window.dispatchEvent(new window.Event('resize'));
      const stacked = side.dataset.stacked === 'true';
      expect(stacked).toBe(area < 936);
      const right = Number.parseInt(side.style.getPropertyValue('--child-panel-right'));
      const width = Number.parseInt(side.style.getPropertyValue('--child-panel-width'));
      expect(right + width).toBeLessThanOrEqual(area);
      if (stacked) { expect(right).toBe(0); expect(width).toBe(area); }
      else {
        expect(right).toBeGreaterThanOrEqual(560);
        expect(width).toBeGreaterThanOrEqual(360);
      }
    }
    click('[data-open-changes]');
    expect(side.hidden).toBe(true);
  });
  it('keeps the scroll of the changes list and its open patches across refreshes', async () => {
    const git = (...args: string[]) => execFileSync('git', args, { cwd: directory, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    git('init', '-b', 'main'); git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@localhost');
    await writeFile(join(directory, 'base.txt'), 'base\n'); git('add', 'base.txt'); git('commit', '-m', 'Initial');
    git('switch', '-c', 'task-work'); await writeFile(join(directory, 'work.txt'), 'one\n'); git('add', 'work.txt'); git('commit', '-m', 'Work'); git('switch', 'main');
    await createProject(); await createTask('Scrolled changes');
    Object.assign(server.service.store.state.tasks[0]!, { taskBranch: 'task-work' }); broadcastEdits();
    if (element('#task-panel').hidden) click('.task-card');
    await wait(() => expect(element('#task-panel .detail-tabs [data-open-changes]')).toBeTruthy());
    click('[data-open-changes]');
    await wait(() => expect(element('#child-changes-host [data-change-path="work.txt"]')).toBeTruthy());
    click('#child-changes-host [data-change-path="work.txt"]');
    await wait(() => expect(element('#child-changes-host .change-diff').textContent).toContain('+one'));
    const body = element('#child-changes-host .changes-body');
    await wait(() => expect((element('[data-changes-refresh]') as HTMLButtonElement).disabled).toBe(false));
    body.scrollTop = 120; element('#child-changes-host .change-diff').scrollTop = 40;
    // An unchanged refresh leaves the list alone, even while the refresh button toggles.
    const row = element('#child-changes-host [data-change-path="work.txt"]');
    click('[data-changes-refresh]');
    await wait(() => expect((element('[data-changes-refresh]') as HTMLButtonElement).disabled).toBe(true));
    await wait(() => expect((element('[data-changes-refresh]') as HTMLButtonElement).disabled).toBe(false));
    expect(element('#child-changes-host [data-change-path="work.txt"]')).toBe(row);
    // New work rewrites the rows but not the reader's place.
    git('switch', 'task-work'); await writeFile(join(directory, 'work.txt'), 'one\ntwo\n'); git('add', 'work.txt'); git('commit', '-m', 'More'); git('switch', 'main');
    click('[data-changes-refresh]');
    await wait(() => expect(element('#child-changes-host .change-diff').textContent).toContain('+two'));
    expect(element('#child-changes-host .changes-body')).toBe(body);
    expect(body.scrollTop).toBe(120);
    expect(element('#child-changes-host .change-diff').scrollTop).toBe(40);
  });
  it('lists changes a page at a time and loads each diff on click, cached until a refresh', async () => {
    const git = (...args: string[]) => execFileSync('git', args, { cwd: directory, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    git('init', '-b', 'main'); git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@localhost');
    await writeFile(join(directory, 'base.txt'), 'base\n'); git('add', 'base.txt'); git('commit', '-m', 'Initial');
    git('switch', '-c', 'task-many'); await mkdir(join(directory, 'many'));
    for (let index = 0; index < 250; index++) await writeFile(join(directory, 'many', `f${String(index).padStart(3, '0')}.txt`), `line-${index}\n`);
    git('add', 'many'); git('commit', '-m', 'Many'); git('switch', 'main');
    await createProject(); await createTask('Many changes');
    Object.assign(server.service.store.state.tasks[0]!, { taskBranch: 'task-many' }); broadcastEdits();
    const transport = window.fetch, reads: string[] = [], lists: string[] = [];
    vi.spyOn(window, 'fetch').mockImplementation((async (path: string | URL | Request, init?: RequestInit) => {
      const response = await transport(path as never, init as never), url = String(path);
      if (url.includes('/changes?file=')) reads.push(decodeURIComponent(url.split('file=')[1]!));
      else if (url.endsWith('/changes') && (init?.method ?? 'GET') === 'GET') lists.push(await response.clone().text());
      return response;
    }) as never);
    if (element('#task-panel').hidden) click('.task-card');
    await wait(() => expect(element('#task-panel .detail-tabs [data-open-changes]')).toBeTruthy());
    click('[data-open-changes]');
    await wait(() => expect(window.document.querySelectorAll('#child-changes-host [data-change-path]').length).toBe(200));
    expect(element('[data-changes-more]').textContent).toContain('50');
    click('[data-changes-more]');
    await wait(() => expect(window.document.querySelectorAll('#child-changes-host [data-change-path]').length).toBe(250));
    expect(window.document.querySelector('[data-changes-more]')).toBeNull();
    const row = '#child-changes-host [data-change-path="many/f000.txt"]';
    click(row);
    await wait(() => expect(element('#child-changes-host .change-diff').textContent).toContain('+line-0'));
    expect(reads).toEqual(['many/f000.txt']);
    // Closing and opening again reads the cached patch.
    click(row); click(row);
    await wait(() => expect(element('#child-changes-host .change-diff').textContent).toContain('+line-0'));
    expect(reads).toEqual(['many/f000.txt']);
    // A refresh drops the cache: a closed row reads its patch again on the next click.
    click(row);
    await wait(() => expect((element('[data-changes-refresh]') as HTMLButtonElement).disabled).toBe(false));
    click('[data-changes-refresh]');
    await wait(() => expect((element('[data-changes-refresh]') as HTMLButtonElement).disabled).toBe(false));
    expect(window.document.querySelectorAll('#child-changes-host [data-change-path]').length).toBe(200);
    click(row);
    await wait(() => expect(reads).toEqual(['many/f000.txt', 'many/f000.txt']));
    // The list requests carry paths and counts only, never patch content.
    expect(lists.length).toBeGreaterThan(0);
    for (const list of lists) { expect(list).not.toContain('line-'); expect(list).not.toContain('@@'); }
  });
  it('shows a failed diff read inside its own row only', async () => {
    const git = (...args: string[]) => execFileSync('git', args, { cwd: directory, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    git('init', '-b', 'main'); git('config', 'user.name', 'Test'); git('config', 'user.email', 'test@localhost');
    await writeFile(join(directory, 'base.txt'), 'base\n'); git('add', 'base.txt'); git('commit', '-m', 'Initial');
    git('switch', '-c', 'task-fail'); await writeFile(join(directory, 'a.txt'), 'a\n'); await writeFile(join(directory, 'b.txt'), 'b\n'); git('add', 'a.txt', 'b.txt'); git('commit', '-m', 'Two'); git('switch', 'main');
    await createProject(); await createTask('Failing diff');
    Object.assign(server.service.store.state.tasks[0]!, { taskBranch: 'task-fail' }); broadcastEdits();
    const transport = window.fetch;
    vi.spyOn(window, 'fetch').mockImplementation((async (path: string | URL | Request, init?: RequestInit) => {
      if (String(path).includes('/changes?file=a.txt')) return new Response(JSON.stringify({ error: 'Diff failed' }), { status: 500, headers: { 'content-type': 'application/json' } });
      return transport(path as never, init as never);
    }) as never);
    if (element('#task-panel').hidden) click('.task-card');
    await wait(() => expect(element('#task-panel .detail-tabs [data-open-changes]')).toBeTruthy());
    click('[data-open-changes]');
    await wait(() => expect(element('#child-changes-host [data-change-path="a.txt"]')).toBeTruthy());
    click('#child-changes-host [data-change-path="a.txt"]');
    await wait(() => expect(element('#child-changes-host [data-change-path="a.txt"] + .change-diff [role="alert"]')).toBeTruthy());
    click('#child-changes-host [data-change-path="b.txt"]');
    await wait(() => expect(element('#child-changes-host [data-change-path="b.txt"] + .change-diff').textContent).toContain('+b'));
    expect(window.document.querySelectorAll('#child-changes-host [role="alert"]').length).toBe(1);
  });
  it('opens the context window of a task agent beside the task and maps it next to the free space', async () => {
    await createProject(); await createTask('Context work');
    const sessionId = randomUUID(), at = new Date().toISOString(), folder = join(directory, 'claude-history', 'projects', directory.replace(/[^a-zA-Z0-9]/g, '-'));
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, `${sessionId}.jsonl`), [
      { type: 'user', sessionId, cwd: directory, timestamp: at, message: { role: 'user', content: 'Fix checkout' } },
      { type: 'assistant', sessionId, cwd: directory, timestamp: at, message: { id: 'msg_1', model: 'claude-opus-5-5', content: [{ type: 'tool_use', id: 'toolu_1', name: 'Read', input: { file_path: join(directory, 'payment.ts') } }], usage: { input_tokens: 5, cache_read_input_tokens: 40000, cache_creation_input_tokens: 0, output_tokens: 20 } } },
      { type: 'user', sessionId, cwd: directory, timestamp: at, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'x'.repeat(8000) }] } },
    ].map(row => JSON.stringify(row)).join('\n') + '\n');
    const task = server.service.store.state.tasks[0]!;
    server.service.store.state.runs.push({ id: 'run_context', taskId: task.id, provider: 'claude', sessionId, status: 'completed', startedAt: at, finishedAt: at, exitCode: 0, executionMode: 'native', pendingCommands: [], continuation: 0, terminalMode: 'stream', workspacePath: directory } as never);
    task.currentRunId = 'run_context'; broadcastEdits();
    if (element('#task-panel').hidden) click('.task-card');
    await wait(() => expect(element('#task-panel .detail-tabs [data-open-context]').textContent).toBe('Bağlam'));
    click('[data-open-context]');
    const side = element('#agent-child-panel');
    expect(side.hidden).toBe(false); expect(side.dataset.view).toBe('context');
    await wait(() => expect(element('#child-context-host .context-window').textContent).toBe('200K'));
    expect(element('#child-context-host .context-agent-name').textContent).toBe('Claude Code');
    expect(element('#child-agent-title').textContent).toBe('Bağlam penceresi');
    // The button shows the share once the map has been read.
    await wait(() => expect(element('#task-panel [data-open-context] .nav-count').textContent).toMatch(/^\d+%$/));
    const snapshot = (await (await fetch(new URL('/api/runs/run_context/context', server.url), undefined)).json()).snapshot;
    const rects = (window as unknown as { AIWSContext: { layout: (snapshot: unknown, width: number, height: number) => any[] } }).AIWSContext.layout(snapshot, 600, 400), free = rects.find((rect: { block: { id: string } }) => rect.block.id === 'free');
    expect(free.x).toBeGreaterThan(0); expect(free.x + free.w).toBeCloseTo(600);
    expect(rects.filter((rect: { block: { id: string } }) => rect.block.id !== 'free').every((rect: { x: number; w: number; h: number }) => rect.x + rect.w <= free.x + 0.01 && rect.h > 0)).toBe(true);
    const host = element('#child-context-host'), map = element('#child-context-host .context-map');
    Object.defineProperty(map, 'clientWidth', { configurable: true, value: 600 });
    Object.defineProperty(map, 'clientHeight', { configurable: true, value: 400 });
    let openedPath = '';
    const openSpy = vi.spyOn(server.service, 'openRunContextFile').mockImplementation(async (_runId, input: any) => { openedPath = String(input?.path ?? ''); return { ok: true }; });
    const ctx = (window as unknown as { AIWSContext: { render: (host: Element, props: unknown) => void; layout: (snapshot: unknown, width: number, height: number, hidden?: Set<string>) => any[] } }).AIWSContext;
    ctx.render(host, { snapshot, agents: [{ id: 'run_context|', name: 'Claude Code', provider: 'claude', window: 200000 }], selected: 'run_context|', live: false, onOpenFile: (path: string) => server.service.openRunContextFile('run_context', { path }) });
    const badgeTokens = [...window.document.querySelectorAll('#child-context-host .context-badge')].map(badge => badge.getAttribute('data-context-toggle')).filter(id => id !== 'free').map(id => snapshot.blocks.find((block: { id: string }) => block.id === id).tokens);
    expect(badgeTokens.length).toBeGreaterThan(1); expect(badgeTokens).toEqual([...badgeTokens].sort((a, b) => b - a));
    const freeBadge = element('#child-context-host [data-context-toggle="free"]');
    expect(freeBadge.getAttribute('aria-pressed')).toBe('true');
    click('#child-context-host [data-context-toggle="free"]');
    expect(freeBadge.getAttribute('aria-pressed')).toBe('false');
    const withoutFree = ctx.layout(snapshot, 600, 400, new Set(['free']));
    expect(withoutFree.some((rect: { block: { id: string } }) => rect.block.id === 'free')).toBe(false);
    expect(Math.max(...withoutFree.map((rect: { x: number; w: number }) => rect.x + rect.w))).toBeCloseTo(600);
    click('#child-context-host .context-block[data-key="file:payment.ts"]');
    await wait(() => expect(openedPath).toBe(join(directory, 'payment.ts')));
    openSpy.mockRestore();
    click('[data-open-context]');
    expect(side.hidden).toBe(true);
  });
  it('opens token quota details from the footer, refreshes data and preserves keyboard shortcuts', async () => {
    await mkdir(join(directory,'.windows-ai-token-viewer'),{recursive:true});
    await writeFile(join(directory,'.windows-ai-token-viewer','usage-cache.json'),JSON.stringify({codex:{updated_at:new Date().toISOString(),value:{rate_limit:{primary_window:{used_percent:24,reset_at:Math.floor(Date.now()/1000)+3600},secondary_window:{used_percent:63,reset_at:Math.floor(Date.now()/1000)+86400}}}},claude:{updated_at:new Date().toISOString(),value:{five_hour:{utilization:4},seven_day:{utilization:27},buckets:[{id:'weekly_scoped:fable',label:'Weekly (Fable)',scope:'Fable',window:{usedPercent:30,resetsAt:new Date(Date.now()+86400000).toISOString(),windowMinutes:10080}}]}}}));
    expect(element('#token-countdown').getAttribute('aria-haspopup')).toBe('dialog');
    click('#token-countdown');await wait(()=>expect(element('#token-usage-detail').textContent).toContain('%24'));
    expect(element('#token-countdown').textContent).toMatch(/%76.*%37/);
    expect(element('#token-usage-detail').textContent).toContain('OpenAI Codex');
    expect(element('#token-usage-detail').textContent).toContain('Haftalık kota (Fable)');
    expect(element('#token-usage-detail').textContent).toContain('Kullanım verisi yok');
    await wait(()=>expect(element('[data-token-refresh]').hasAttribute('aria-disabled')).toBe(false));
    click('[data-token-refresh]');expect(element('[data-token-refresh]').getAttribute('aria-disabled')).toBe('true');
    await wait(()=>expect(element('[data-token-refresh]').textContent).toBe('Güncel'));
    click('#close-modal');expect(element('#modal').hasAttribute('open')).toBe(false);
    await createProject();await wait(()=>expect(element('#modal').hasAttribute('open')).toBe(false));element('#create-task').dispatchEvent(new window.KeyboardEvent('keydown',{key:'n',bubbles:true}));
    expect(element('#modal').hasAttribute('open')).toBe(true);expect(window.document.querySelector('#field-title')).not.toBeNull();
  });
  it('filters task model dropdowns by provider and inherited agent, clears stale choices and saves the selection', async () => {
    const agent=server.service.catalog.createAgent({name:'Claude profile',provider:'claude',model:'sonnet'});
    await createProject();click('#create-task');
    const change=(selector:string,value:string)=>{input(selector,value);element(selector).dispatchEvent(new window.Event('change',{bubbles:true}) as unknown as Event);};
    const options=()=>[...element<HTMLSelectElement>('#field-model-choice').options].map(option=>option.value);
    expect(element('#field-model-choice').tagName).toBe('SELECT');
    expect(options()).toContain('gpt-6.1-sol');expect(options()).not.toContain('claude-sonnet-5-5');
    change('#field-model-choice','gpt-6.1-sol');expect(element<HTMLInputElement>('#field-model').value).toBe('gpt-6.1-sol');
    change('#field-provider','claude');expect(options()).toContain('claude-sonnet-5-5');expect(options()).not.toContain('gpt-6.1-sol');expect(element<HTMLInputElement>('#field-model').value).toBe('');
    change('#field-agentId',agent.id);expect(element('#field-model-choice').textContent).toContain('Agenttan · sonnet');expect(options()).toContain('claude-opus-5-5');
    change('#field-model-choice','claude-opus-5-5');input('#field-title','Selected model');submit('#modal form');
    await wait(()=>expect(server.service.snapshot().tasks).toHaveLength(1));
    expect(server.service.snapshot().tasks[0]).toMatchObject({agentId:agent.id,modelOverride:'claude-opus-5-5'});
  });
  it('supports custom agent model IDs, preserves saved IDs and updates provider model lists', async () => {
    click('#agents-nav');click('#create-task');
    const change=(selector:string,value:string)=>{input(selector,value);element(selector).dispatchEvent(new window.Event('change',{bubbles:true}) as unknown as Event);};
    change('#field-provider','opencode');
    expect(element('#field-model-choice').textContent).toContain('openai/gpt-5');
    change('#field-model-choice','__custom__');expect(element<HTMLInputElement>('#field-model').hidden).toBe(false);
    input('#field-model','gateway/private-model');input('#field-name','Custom model profile');submit('#modal form');
    await wait(()=>expect(server.service.snapshot().agents).toHaveLength(1));
    const agent=server.service.snapshot().agents[0]!;expect(agent.model).toBe('gateway/private-model');
    await wait(()=>expect(element('#modal').hasAttribute('open')).toBe(false));click(`[data-edit-agent="${agent.id}"]`);
    expect(element<HTMLSelectElement>('#field-model-choice').value).toBe('gateway/private-model');
    change('#field-provider','claude');expect(element<HTMLInputElement>('#field-model').value).toBe('');expect(element('#field-model-choice').textContent).not.toContain('gateway/private-model');
    change('#field-model-choice','claude-haiku-5-5');submit('#modal form');
    await wait(()=>expect(server.service.snapshot().agents[0]).toMatchObject({provider:'claude',model:'claude-haiku-5-5'}));
  });
  it('uses the one provider, model and reasoning picker on every screen', async () => {
    await createProject();const project=server.service.snapshot().projects[0]!;const item=server.service.createTask({projectId:project.id,title:'Shared picker'});
    await wait(()=>expect(window.document.querySelectorAll('.task-card')).toHaveLength(1));
    // Every screen opens the same panel: providers beside the model list, the reasoning section below it.
    const panel=(trigger:string)=>{const button=element(trigger);expect(button.classList.contains('model-trigger')).toBe(true);button.click();const menu=element(`#${button.getAttribute('aria-controls')}`);expect(menu.hidden).toBe(false);for(const part of ['.model-providers','.model-menu-list','.model-reasoning'])expect(menu.querySelector(part),part).not.toBeNull();return menu;};
    const closeModal=async()=>{click('#close-modal');await wait(()=>expect(element('#modal').hasAttribute('open')).toBe(false));};
    click('#create-task');panel('#field-model-trigger');await closeModal();
    click('#agents-nav');click('#create-task');panel('#field-model-trigger');await closeModal();
    click('[data-project]');click('#project-tab-schedules');click('[data-action="new-schedule"]');panel('.schedule-composer-bar .model-trigger');await closeModal();
    click('#project-tab-board');await wait(()=>expect(window.document.querySelector(`[data-card-agent="${item.id}"]`)).not.toBeNull());
    click(`[data-card-agent="${item.id}"]`);for(const part of ['.model-providers','.model-menu-list','.model-reasoning'])expect(element(`.card-agent-picker .model-menu ${part}`)).toBeTruthy();click(`[data-card-agent="${item.id}"]`);expect(window.document.querySelector('.card-agent-picker')).toBeNull();
    click(`[data-open-task="${item.id}"]`);click('[data-detail-tab="info"]');panel('#info-model-trigger');
  });
  it('shows the reasoning level only for models that take one and picks Antigravity levels as model variants', async () => {
    server.service.store.state.providerModels={codex:{models:[{id:'gpt-6.1-sol',efforts:['low','high']},{id:'gpt-plain',efforts:[]}],refreshedAt:new Date().toISOString(),source:'test'}};broadcastEdits();
    await createProject();click('#create-task');
    const menu=()=>element('#field-model-menu'),level=()=>element('#field-model-menu .model-reasoning');
    click('#field-model-trigger');click('#field-model-menu [data-provider-value="codex"]');
    click('#field-model-menu .model-option[data-model-value="gpt-6.1-sol"]');expect(element<HTMLInputElement>('#field-model').value).toBe('gpt-6.1-sol');
    expect([...element<HTMLSelectElement>('#field-reasoningEffort').options].map(option=>option.value)).toEqual(['','low','high']);expect(level().hidden).toBe(false);
    edit('#field-reasoningEffort','high');click('#field-model-trigger');click('#field-model-menu .model-option[data-model-value="gpt-plain"]');
    expect(element<HTMLSelectElement>('#field-reasoningEffort').value).toBe('');expect(level().hidden).toBe(true);
    // Antigravity names one model per level: one row per model, and the level chooses the variant.
    click('#field-model-trigger');click('#field-model-menu [data-provider-value="agy"]');
    const names=[...menu().querySelectorAll('.model-option-name>span:first-child')].map(node=>node.textContent);
    expect(names).toContain('gemini-4-argon');expect(names).not.toContain('gemini-4-argon-high');expect(names).toContain('gpt-oss-120b-medium');
    click('#field-model-menu .model-option[data-model-value="gemini-4-argon-medium"]');expect(element<HTMLInputElement>('#field-model').value).toBe('gemini-4-argon-medium');
    click('#field-model-trigger');expect(level().hidden).toBe(false);expect(level().classList.contains('is-model-level')).toBe(true);
    expect([...level().querySelectorAll('.view-tab')].map(tab=>(tab as HTMLElement).dataset.level)).toEqual(['low','medium','high']);
    click('#field-model-menu .view-tab[data-level="high"]');expect(element<HTMLInputElement>('#field-model').value).toBe('gemini-4-argon-high');expect(element<HTMLSelectElement>('#field-reasoningEffort').value).toBe('');
    expect(element('#field-model-trigger .model-trigger-level').hidden).toBe(false);
    click('#field-model-menu .model-option[data-model-value="gpt-oss-120b-medium"]');click('#field-model-trigger');expect(level().hidden).toBe(true);
    input('#field-title','Antigravity level');submit('#modal form');
    await wait(()=>expect(server.service.snapshot().tasks[0]).toMatchObject({provider:'agy',model:'gpt-oss-120b-medium'}));expect(server.service.snapshot().tasks[0]!.reasoningEffort).toBeUndefined();
  });
  it('shows checked, draining and unchecked system states and toggles the real API', async () => {
    const checkbox = () => element<HTMLInputElement>('#system-enabled');
    expect(checkbox().checked).toBe(true);
    click('#system-enabled');
    await wait(() => expect(server.service.snapshot().settings.systemEnabled).toBe(false));
    await wait(() => expect(element('#system-status').textContent).toBe('Sistem durdu'));
    expect(checkbox().checked).toBe(false);
    click('#system-enabled');
    await wait(() => expect(server.service.snapshot().settings.systemEnabled).toBe(true));
    await wait(() => expect(checkbox().disabled).toBe(false));
    const project = server.service.createProject({ name: 'Drain UI', repositoryPath: directory });
    const task = server.service.createTask({ projectId: project.id, title: 'Working', provider: 'command', command: { executable: process.execPath, args: ['-e', 'process.stdin.resume();setTimeout(()=>process.exit(0),1500)'] } });
    const run = server.service.startTask(task.id);
    await wait(() => expect(checkbox().checked).toBe(true));
    click('#system-enabled');
    await wait(() => expect(element('#system-status').textContent).toBe('Durduruluyor…'));
    expect(checkbox().indeterminate).toBe(true);
    expect(element('#system-control').getAttribute('aria-busy')).toBe('true');
    expect(element<HTMLElement>('#system-control .ui-spinner').hidden).toBe(false);
    await wait(() => expect(element('#system-status').textContent).toBe('Sistem durdu'));
    expect(server.service.run(run.id).status).toBe('completed');
    expect(checkbox().indeterminate).toBe(false);
    expect(checkbox().checked).toBe(false);
    expect(element<HTMLElement>('#system-control .ui-spinner').hidden).toBe(true);
  });
  it('reads only card runs on the board, then loads timeline and task history on demand', async () => {
    await createProject();
    const projectId=server.service.snapshot().projects[0]!.id;
    const task=server.service.createTask({projectId,title:'Timeline history',status:'done'});
    const at=(offset:number)=>new Date(Date.now()-offset*1000).toISOString();
    const stored=server.service.task(task.id);
    for(const [id,seconds] of [['past',300],['current',200],['recent',100]] as const){
      server.service.store.records.addRun({id,taskId:task.id,provider:'codex',status:'completed',startedAt:at(seconds),
        finishedAt:at(seconds-2),exitCode:0,executionMode:'native',pendingCommands:[],continuation:0} as never);
    }
    stored.currentRunId='current';broadcastEdits();
    await wait(()=>expect(window.eval("Boolean(runById('recent'))")).toBe(true));
    await remountRenderer({'aiws.project':projectId});
    await wait(()=>expect(element('.task-card').textContent).toContain('Timeline history'));
    expect(window.eval('state.runs.map(run=>run.id).sort()')).toEqual(['current','recent']);
    const reads=vi.spyOn(server.service,'runPage');
    click('#timeline-view');
    await wait(()=>expect(element('.timeline-bar[data-run="past"]').textContent).toContain('Timeline history'));
    expect(reads.mock.calls.some(([query])=>query.finishedSince)).toBe(true);
    click('#board-view');
    expect(window.eval("timelineHistory")).toBeNull();
    expect(window.eval("runById('past')")).toBeUndefined();
    click('.task-card');
    await wait(()=>expect(window.eval('state.runs.map(run=>run.id).sort()')).toEqual(['current','past','recent']));
  });

  it('shows titles on the timeline, zooms it and opens the shared task detail from a bar', async () => {
    const project = server.service.createProject({ name: 'Timeline QA', repositoryPath: directory });
    const task = server.service.createTask({ projectId: project.id, title: 'Timeline work', provider: 'command', command: { executable: process.execPath, args: ['-e', 'process.exit(0)'] } });
    const run = server.service.startTask(task.id);
    await wait(() => expect(server.service.run(run.id).status).toBe('completed'));
    await wait(() => expect(window.eval(`state.runs.some(run=>run.id==='${run.id}'&&run.finishedAt)`)).toBe(true));
    window.eval(`openProject('${project.id}')`);
    click('#timeline-view');
    const bar = `.timeline-bar[data-run="${run.id}"]`;
    await wait(() => expect(element(bar).textContent).toBe('Timeline work'));
    expect(element(bar).dataset.openTask).toBe(task.id);
    // The click stays open past the document's outside-click handler, in the panel the board uses.
    click(bar);
    await wait(() => expect(element('#task-detail-title').textContent).toBe('Timeline work'));
    expect(element('#task-panel').hidden).toBe(false);
    expect(window.document.querySelector('#task-panel .detail-project')).toBeNull();
    click('#close-panel');
    await wait(() => expect(element('#task-panel').hidden).toBe(true));
    const before = element('.timeline-zoom-level').textContent;
    click('[data-zoom=in]');
    await wait(() => expect(element('.timeline-zoom-level').textContent).not.toBe(before));
    expect(element('.timeline-now').hidden).toBe(false);
    click('[data-zoom=out]');
    await wait(() => expect(element('.timeline-zoom-level').textContent).toBe(before));
    expect(element('[data-range].active').dataset.range).toBeTruthy();
    window.eval(`switchScreen('overview')`);
    await wait(() => expect(element(bar).textContent).toBe('Timeline QATimeline work'));
    expect(element(`${bar} .timeline-bar-project`).textContent).toBe('Timeline QA');
    click('#board-view');
  });
  async function createTask(title = 'Implement renderer flow'): Promise<void> {
    click('#create-task'); input('#field-title', title); input('#field-description', 'Verify actual API persistence and streaming.'); submit('#modal form');
    await wait(() => expect(window.document.querySelectorAll('.task-card')).toHaveLength(1));
    await wait(() => expect(element('#modal').hasAttribute('open')).toBe(false));
    click('[data-open-task]');
  }
  // A console built for the first time mounts on the frame after its skeleton.
  const consoleMounted = () => wait(() => expect(window.document.querySelector('#agent-console-host:not([data-loading]) [data-aiws-conversation]')).not.toBeNull());
  it('keeps a terminal run chat behind the skeleton until its transcript is read', async () => {
    await createProject(); await createTask();
    window.eval(`(()=>{
      const realApi=api,gate=new Promise(resolve=>{window.__openTranscript=resolve;});
      window.api=async (path,...rest)=>{
        if(path==='/runs/pty-run/agents')return {agentTree:{rootId:'root',agents:[{id:'root',transcriptAvailable:true}]},sourceAvailable:true,warnings:[]};
        if(path.startsWith('/runs/pty-run/agents/root/transcript')){await gate;return {runs:[],events:[],messages:[{id:'loaded-message',authorType:'user',authorName:'You',text:'Okunan sohbet',createdAt:new Date().toISOString()}],nextCursor:null};}
        return realApi(path,...rest);
      };
      window.__ptyRun={id:'pty-run',taskId:state.tasks[0].id,provider:historyProviders[0],terminalMode:'pty',status:'running',startedAt:new Date(Date.now()-60000).toISOString(),events:[]};
      window.__mountPty=()=>{if(!state.runs.includes(window.__ptyRun)){state.runs.push(window.__ptyRun);stateVersion++;}detailTab='console';mountTaskConsole({...state.tasks[0],currentRunId:'pty-run'},window.__ptyHost);};
      window.__ptyHost=document.createElement('div');document.body.append(window.__ptyHost);window.__mountPty();
    })()`);
    const host = (window as any).__ptyHost as HTMLElement;
    expect(host.querySelector('.console-skeleton')).not.toBeNull();
    expect(host.querySelector('[data-aiws-conversation]')).toBeNull();
    (window as any).__openTranscript();
    await wait(() => expect(window.eval(`rootTranscriptPending('/runs/pty-run/agents',()=>{})`)).toBe(false));
    await wait(() => expect(window.eval('loadTaskJournal(state.tasks[0].id).loaded')).toBe(true));
    window.eval('__mountPty()');
    expect(host.querySelector('.console-skeleton')).toBeNull();
    await wait(() => expect(host.textContent).toContain('Okunan sohbet'));
  });
  it('opens the newest PTY page, replaces earlier pages and stops polling completed runs', async () => {
    await createProject(); await createTask('Window');
    const task=server.service.snapshot().tasks[0]!;
    window.eval(`(()=>{
      const realApi=api;window.__requests=[];window.__latest='Recent entry';
      window.api=async (path,...rest)=>{
        if(path==='/runs/window/agents')return {agentTree:{rootId:'root',agents:[{id:'root',transcriptAvailable:true}]},sourceAvailable:true,warnings:[]};
        if(path.startsWith('/runs/window/agents/root/transcript')){
          const query=new URLSearchParams(path.split('?')[1]),cursor=query.get('cursor');
          window.__requests.push([query.get('tail'),cursor]);
          return {runs:[],events:[],messages:[{id:cursor?'old':'new',authorType:'user',authorName:'You',text:cursor?'Earlier entry':window.__latest,createdAt:'2026-11-01T00:00:30Z'}],nextCursor:cursor?null:'30'};
        }
        return realApi(path,...rest);
      };
    })()`);
    server.service.store.state.runs.push({taskId:task.id,executionMode:'native',pendingCommands:[],continuation:0,terminalMode:'pty',
      id:'window',provider:'codex',status:'completed',startedAt:'2026-11-01T00:00:00Z',finishedAt:'2026-11-01T00:01:00Z',exitCode:0,sessionId:'window-session'} as never);
    Object.assign(server.service.store.state.tasks[0]!,{currentRunId:'window',provider:'codex'});
    broadcastEdits();click('#detail-tab-console');
    const timeline=()=>element('#task-panel .cv-timeline').textContent;
    await wait(()=>expect(timeline()).toContain('Recent entry'));
    expect(window.eval('window.__requests')).toEqual([['1',null]]);
    click('[data-transcript-page="older"]');
    await wait(()=>expect(timeline()).toContain('Earlier entry'));
    expect(timeline()).not.toContain('Recent entry');
    await wait(()=>expect(window.document.querySelector('[data-transcript-page="latest"]')).not.toBeNull());
    click('[data-transcript-page="latest"]');
    await wait(()=>expect(timeline()).toContain('Recent entry'));
    expect(timeline()).not.toContain('Earlier entry');
    window.eval('clearTimeout(agentSourceTimer);pollAgentSources()');
    expect(window.eval('window.__requests')).toEqual([['1',null],['1','30'],['1',null]]);
    window.eval(`window.__latest='Update entry';const path='/runs/window/agents';
      rootTranscriptPending(path,scheduleRender,{taskId:selectedTaskId,status:'running'});
      rootTranscriptPending(path,scheduleRender,{taskId:selectedTaskId,status:'completed'});`);
    await wait(()=>expect(timeline()).toContain('Update entry'));
    click('#close-panel');
    await wait(()=>expect(window.eval("agentSourceCache.has('/runs/window/agents')")).toBe(false));
  });
  it('lets plugins extend the shell, pages, project tabs, task editor, task detail, cards, themes and the plugins settings page', async () => {
    await createProject();
    await wait(() => expect(window.eval('typeof AIWSPlugins.list')).toBe('function'));
    window.eval(`AIWSPlugins.activate({id:'acme.ui'},{activate(aiws){
      const id=aiws.plugin.id;window.__pluginAiws=aiws;
      aiws.sidebar.addItem({id:'stats',label:{tr:'İstatistik',en:'Stats'},icon:'check',page:'stats',badge:()=>7});
      aiws.pages.register({id:'stats',title:'İstatistik sayfası',summary:'Eklenti özeti',render(container){container.innerHTML=aiws.ui.html\`<p id="plugin-page-body">\${'<b>kaçış</b>'}</p>\`;return {update(){window.__pageUpdates=(window.__pageUpdates||0)+1;},unmount(){window.__pageUnmounted=true;}};}});
      aiws.topbar.addButton({id:'ping',label:'Ping',onClick:()=>aiws.ui.toast('pong')});
      aiws.projectTabs.add({id:'notes',label:'Notlar',render(container,ctx){container.innerHTML='<p id="plugin-tab-body">'+aiws.ui.esc(ctx.project.name)+'</p>';}});
      aiws.taskForm.addSection({id:'estimate',title:'Tahmin',placement:'main',render(container,ctx){container.innerHTML='<input id="plugin-estimate" value="'+(ctx.data.estimate??'')+'">';return {validate:()=>container.querySelector('#plugin-estimate').value==='x'?'Sayı gir':null,collect:()=>({estimate:Number(container.querySelector('#plugin-estimate').value)})};}});
      aiws.taskForm.addSection({id:'risk',title:'Risk',render(container){container.innerHTML='<select id="plugin-risk"><option value="high">high</option></select>';},collect:container=>({risk:container.querySelector('#plugin-risk').value})});
      aiws.taskCard.addBadge({id:'estimate',render:task=>task.pluginData?.[id]?.estimate?{text:task.pluginData[id].estimate+' SP',tone:'accent'}:null});
      aiws.taskDetail.addSection({id:'plan',title:'Plan',placement:'sidebar',render(container,ctx){container.innerHTML='<p id="plugin-detail-section">'+ctx.data.estimate+'</p>';return {update(next){container.querySelector('p').textContent=String(next.data.estimate);}};}});
      aiws.taskDetail.addTab({id:'checks',label:'Kontroller',render(container,ctx){container.innerHTML='<p id="plugin-detail-tab">'+aiws.ui.esc(ctx.task.title)+'</p>';}});
      aiws.taskDetail.addAction({id:'mark',label:'İşaretle',run:ctx=>{window.__actionTask=ctx.task.id;}});
      aiws.themes.register({id:'night',name:'Gece',dark:{surface:'#101010',accent:'#ff00aa'},light:{accent:'#aa0055'}});
      aiws.events.on('task:created',({task})=>{window.__createdTitle=task.title;});
    }})`);
    await wait(() => expect(element('#plugin-nav').hidden).toBe(false));
    expect(element('#plugin-nav-label').hidden).toBe(false);
    expect(element('[data-plugin-nav="acme.ui/stats"]').textContent).toContain('İstatistik');
    expect(element('[data-plugin-nav="acme.ui/stats"] .nav-count').textContent).toBe('7');
    expect(element('[data-plugin-topbar="acme.ui/ping"]').textContent).toBe('Ping');

    click('[data-plugin-nav="acme.ui/stats"]');
    await wait(() => expect(element('#plugin-page-body').innerHTML).toBe('&lt;b&gt;kaçış&lt;/b&gt;'));
    expect(element('#breadcrumb-project').textContent).toBe('İstatistik sayfası');
    expect(element('[data-plugin-nav="acme.ui/stats"]').classList.contains('active')).toBe(true);
    expect(element('#board').classList.contains('plugin-page-board')).toBe(true);
    window.eval('render()'); expect(window.eval('window.__pageUpdates')).toBeGreaterThan(0);

    click(`[data-project="${server.service.snapshot().projects[0]!.id}"]`);
    await wait(() => expect(window.eval('window.__pageUnmounted')).toBe(true));
    click('[data-plugin-project-tab="plugin:acme.ui/notes"]');
    await wait(() => expect(element('#plugin-tab-body').textContent).toBe('Renderer QA'));
    expect(element('[data-plugin-project-tab="plugin:acme.ui/notes"]').getAttribute('aria-selected')).toBe('true');
    expect(element('#project-tab-board').getAttribute('aria-selected')).toBe('false');
    click('#project-tab-board');

    click('#create-task');
    await wait(() => expect(element('#modal').hasAttribute('open')).toBe(true));
    expect(element('[data-plugin-slot="task-form-main"] #plugin-estimate')).toBeTruthy();
    expect(element('#task-tab-plugin-acme-ui-risk').textContent).toContain('Risk');
    expect(element('#task-options-plugin-acme-ui-risk #plugin-risk')).toBeTruthy();
    input('#field-title', 'Plugin task'); input('#plugin-estimate', 'x'); submit('#modal form');
    await wait(() => expect(element('#modal .form-error').textContent).toContain('Tahmin: Sayı gir'));
    input('#plugin-estimate', '5'); submit('#modal form');
    await wait(() => expect(server.service.snapshot().tasks).toHaveLength(1));
    expect(server.service.snapshot().tasks[0]!.pluginData).toEqual({ 'acme.ui': { estimate: 5, risk: 'high' } });
    await wait(() => expect(element('.task-card .plugin-card-badge').textContent).toBe('5 SP'));
    expect(element('.task-card .plugin-card-badge').getAttribute('data-tone')).toBe('accent');
    await wait(() => expect(window.eval('window.__createdTitle')).toBe('Plugin task'));

    click('[data-open-task]'); click('#detail-tab-info');
    await wait(() => expect(element('[data-plugin-slot="task-detail-sidebar"] #plugin-detail-section').textContent).toBe('5'));
    const task = server.service.snapshot().tasks[0]!;
    expect((await window.eval(`window.__pluginAiws.tasks.query({ids:['${task.id}']})`)).items).toMatchObject([{id:task.id}]);
    expect(window.eval(`(()=>{
      const events=[],run={id:'short',status:'completed'};
      for(const name of ['run:started','run:finished'])window.__pluginAiws.events.on(name,()=>events.push(name));
      mergeLoadedRecords({runs:[run]});
      const patch={collections:{runs:{upsert:[run],created:[run.id],outside:[run.id]}}};
      applyStatePatch(patch);applyStatePatch(patch);
      applyStatePatch({collections:{runs:{remove:[run.id]}}});
      return events;
    })()`)).toEqual(['run:started','run:finished']);
    await window.eval(`window.__pluginAiws.tasks.setData('${task.id}',{estimate:8,risk:'high'})`);
    await wait(() => expect(element('#plugin-detail-section').textContent).toBe('8'));
    click('[data-plugin-task-action="acme.ui/mark"]'); expect(window.eval('window.__actionTask')).toBe(task.id);
    click('[data-detail-tab="plugin:acme.ui/checks"]');
    await wait(() => expect(element('#plugin-detail-tab').textContent).toBe('Plugin task'));

    window.eval(`window.__pluginAiws.themes.apply('night')`);
    expect(window.document.documentElement.dataset.pluginTheme).toBe('acme.ui/night');
    expect(element('#plugin-theme-style').textContent).toContain('--surface:#101010');
    expect(element('#plugin-theme-style').textContent).toContain('[data-theme=light]{--accent:#aa0055}');

    window.eval(`AIWSPlugins.deactivate('acme.ui')`);
    await wait(() => expect(element('#plugin-nav').hidden).toBe(true));
    expect(window.document.querySelector('[data-plugin-topbar]')).toBeNull();
    expect(window.document.querySelector('[data-detail-tab="plugin:acme.ui/checks"]')).toBeNull();
    expect(window.document.documentElement.dataset.pluginTheme).toBeUndefined();

    click('#settings-button'); click('#settings-tab-plugins');
    await wait(() => expect(element('#plugins-settings [data-plugin-skill-install]').textContent).toContain('Skill’i yükle'));
    expect(element('#plugin-install-path')).toBeTruthy();
    // Only the plugins that ship with AIWS remain: they say so and offer no way to remove them.
    await wait(() => expect(window.document.querySelectorAll('#plugins-settings .plugin-card')).toHaveLength(6));
    expect(element('#plugins-settings').textContent).toContain('Yerleşik');
    expect(window.document.querySelector('#plugins-settings [data-plugin-uninstall]')).toBeNull();
  });

  it('keeps the real Markdown editor usable across draft minimization and other dialogs', async () => {
    window.Range.prototype.getBoundingClientRect = () => ({ left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0, toJSON() {} }) as any;
    window.Range.prototype.getClientRects = () => [] as any;
    for (const path of ['../../node_modules/easymde/dist/easymde.min.js', '../../node_modules/dompurify/dist/purify.min.js', '../images/attachments.js', '../images/file-mentions.js', '../images/markdown-editor.js', '../images/image-viewer.js', '../images/paste-path.js']) window.eval(await readFile(new URL(path, import.meta.url), 'utf8'));
    await createProject();click('#create-task');input('#field-title','Markdown draft');
    const form=element('#task-editor-form'),cm=(element('.CodeMirror') as any).CodeMirror;
    cm.setValue('Initial **description**');cm.setCursor(0,7);
    const refresh=vi.spyOn(cm,'refresh');
    for(let cycle=0;cycle<3;cycle++){
      const cursor=cm.getCursor(),value=cm.getValue();
      element('#modal').dispatchEvent(new window.KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}) as unknown as Event);
      if(cycle){click('#create-project');click('#close-modal');}
      click('#restore-task-draft');
      expect(element('#task-editor-form')).toBe(form);
      expect(window.document.querySelectorAll('.EasyMDEContainer')).toHaveLength(1);
      expect((element('.CodeMirror') as any).CodeMirror).toBe(cm);
      expect(refresh).toHaveBeenCalledTimes(cycle+1);expect(cm.getCursor()).toEqual(cursor);
      expect(cm.getValue()).toBe(value);
      cm.replaceSelection(` edit${cycle}`);
      expect(element<HTMLTextAreaElement>('#field-description').value).toBe(cm.getValue());
    }
    const description=cm.getValue();submit('#task-editor-form');
    await wait(()=>expect(server.service.snapshot().tasks[0]?.description).toBe(description));
    await wait(()=>expect(window.document.querySelector('.EasyMDEContainer')).toBeNull());
    click('#create-task');expect((element('.CodeMirror') as any).CodeMirror.getValue()).toBe('');click('#close-modal');
  });
  it('pages earlier task runs and questions, aborts stale reads and releases only panel rows', async () => {
    await createProject();
    const projectId=server.service.snapshot().projects[0]!.id,task=server.service.createTask({projectId,title:'Attempts',status:'done'});
    const records=server.service.store.records;
    for(let i=0;i<53;i++){
      const at=new Date(Date.UTC(2026,0,1,0,0,i)).toISOString(),runId='attempt_'+i;
      records.addRun({id:runId,taskId:task.id,provider:'codex',status:'completed',startedAt:at,finishedAt:at,
        exitCode:0,executionMode:'native',pendingCommands:[],continuation:0,...(i===0?{reply:'Reply before first page'}:{})});
      records.addQuestion({id:'answer_'+i,taskId:task.id,runId,kind:'question',status:'answered',text:'Question '+i,
        answer:'Answer '+i,createdAt:at,answeredAt:at});
    }
    server.service.store.journal.appendEvent({id:'historic-completion',taskId:task.id,runId:'attempt_0',type:'completed',message:'Finished',createdAt:new Date().toISOString()});
    broadcastEdits();
    await wait(()=>expect(window.eval("Boolean(runById('attempt_52'))")).toBe(true));
    await remountRenderer({'aiws.project':projectId});
    await wait(()=>expect(element('.task-card').textContent).toContain('Attempts'));
    const held=()=>window.eval('[state.runs.length,state.questions.length]');
    expect(held()).toEqual([1,0]);
    click('.task-card');
    await wait(()=>expect(held()).toEqual([50,50]));
    await wait(()=>expect(element('.task-final-status').textContent).toContain('Reply before first page'));
    click('[data-records-more]');
    await wait(()=>expect(held()).toEqual([53,53]));
    await wait(()=>expect(element('.run-history').textContent).toContain('Answer 0'));
    expect(window.document.querySelector('[data-records-more]')).toBeNull();
    click('#close-panel');
    expect(held()).toEqual([1,0]);
    expect(window.eval('state.runs[0].id')).toBe('attempt_52');
    // A pending page has no right to repopulate a closed panel.
    click('.task-card');
    window.eval('window.__detailSignal=taskRecordLoads.get(selectedTaskId).controller.signal');
    click('#close-panel');
    expect(window.eval('window.__detailSignal.aborted')).toBe(true);
    expect(held()).toEqual([1,0]);
  });

  it('pages task journals on demand, retains live updates across cursors and releases expanded pages', async () => {
    await createProject();
    const projectId=server.service.snapshot().projects[0]!.id,task=server.service.createTask({projectId,title:'Long journal',status:'done'});
    const journal=server.service.store.journal;
    const append=(i:number)=>{
      const base={taskId:task.id,runId:null,createdAt:new Date(Date.UTC(2026,0,1,0,0,i)).toISOString()};
      journal.appendEvent({...base,id:'e'+i,type:i===0?'completed':'stdout',message:'event '+i});
      journal.appendMessage({...base,id:'m'+i,agentId:null,authorType:i===0?'agent':i<3?'system':'user',authorName:'Agent',text:i===1?'event 0':'message '+i});
    };
    for(let i=0;i<309;i++)append(i);
    await server.service.store.flush();
    await remountRenderer({'aiws.project':projectId});
    await wait(()=>expect(element('.task-card').textContent).toContain('Long journal'));
    window.eval(`(()=>{
      const original=api;
      window.api=async(path,...rest)=>{
        if(path.includes('completionId=')){window.api=original;throw new Error('Temporary summary failure');}
        return original(path,...rest);
      };
    })()`);
    click('.task-card');
    const ids=(kind:string)=>window.eval(`taskJournals.get(selectedTaskId)?.${kind}.map(item=>item.id)`);
    await wait(()=>expect(ids('events')).toHaveLength(300));
    expect(ids('messages')).toHaveLength(300);
    expect(ids('events')[0]).toBe('e9');
    await wait(()=>expect(element('.task-final-status').textContent).toContain('message 0'));
    await wait(()=>expect(window.eval('[...taskJournals.get(selectedTaskId).lookups.values()].some(item=>item.retryAt)')).toBe(true));
    window.eval('for(const item of taskJournals.get(selectedTaskId).lookups.values())if(item.retryAt)item.retryAt=1;renderDetail()');
    await wait(()=>expect(element('.task-final-status').textContent).toContain('event 0'));
    expect(element('[data-journal-more]').textContent).toBe('Önceki kayıtları yükle');
    append(309);server.service.updateTask(task.id,{priority:3});
    await wait(()=>expect(ids('events').at(-1)).toBe('e309'));
    expect(ids('events')[0]).toBe('e10');
    click('[data-journal-more]');
    await wait(()=>expect(ids('messages')).toHaveLength(310));
    expect(ids('events')).toEqual(Array.from({length:310},(_,i)=>'e'+i));
    expect(window.document.querySelector('[data-journal-more]')).toBeNull();
    window.eval("openActivityEntries.add('e1');openRunSummaries.add('run_1');openCopyFields.add('field')");
    click('#close-panel');
    expect(window.eval(`taskJournals.has('${task.id}')`)).toBe(false);
    expect(window.eval('openActivityEntries.size+openRunSummaries.size+openCopyFields.size')).toBe(0);
  });

  it('shows the full task activity history across runs in chronological order and updates it live', async () => {
    await createProject();await createTask('Activity history');click('[data-detail-tab="info"]');
    expect(element('.task-activity-history').textContent).toContain('henüz işlem kaydı yok');
    expect(element('.detail-information').textContent).not.toContain('Son işlem');
    const task=server.service.snapshot().tasks[0]!;
    const event=(id:string,taskId:string,type:string,message:string,createdAt:string,runId:string|null)=>({id,taskId,type,message,createdAt,runId});
    const first=event('first',task.id,'started','First run started','2026-10-15T10:00:00Z','run_first');
    const second=event('second',task.id,'completed','Full result\n'+ 'detail '.repeat(40)+'<img src=x onerror=alert(1)>','2026-10-15T11:00:00Z','run_first');
    const third=event('third',task.id,'started','Second run started','2026-10-16T10:00:00Z','run_second');
    for(const entry of [third,first,second,event('other','another-task','failed','Unrelated task','2026-10-16T11:00:00Z',null),event('terminal',task.id,'terminal.output','Raw terminal control stream','2026-10-16T11:00:00Z','run_second')])server.service.store.journal.appendEvent(entry as never);
    server.service.updateTask(task.id,{priority:3});
    await wait(()=>expect(window.document.querySelectorAll('.task-activity-history li')).toHaveLength(3));
    expect([...window.document.querySelectorAll('.task-activity-history li')].map(row=>row.getAttribute('data-activity-id'))).toEqual(['first','second','third']);
    expect(element('[data-activity-id="second"] p').textContent).toBe(second.message);
    expect(window.document.querySelector('.task-activity-history img')).toBeNull();
    expect(element('.task-activity-history').textContent).not.toContain('Unrelated task');
    expect(element('.task-activity-history').textContent).not.toContain('Raw terminal');
    expect(element('[data-activity-id="first"] time').getAttribute('datetime')).toBe(first.createdAt);
    expect(element('[data-activity-id="third"] .task-activity-meta').textContent).toContain('SECOND');
    element('.detail-information').scrollTop=120;
    for(const entry of [event('fourth',task.id,'paused','Paused second run','2026-10-16T12:00:00Z','run_second')])server.service.store.journal.appendEvent(entry as never);
    server.service.updateTask(task.id,{priority:2});
    await wait(()=>expect(window.document.querySelectorAll('.task-activity-history li')).toHaveLength(4));
    expect(element('.detail-information').scrollTop).toBe(120);
    click('[data-detail-tab="console"]');click('[data-detail-tab="info"]');
    expect(window.document.querySelectorAll('.task-activity-history li')).toHaveLength(4);
  });
  it('shows answered questions in the information view and keeps the chat thread out of it', async () => {
    await createProject();await createTask('Answered info');click('[data-detail-tab="info"]');
    const task=server.service.snapshot().tasks[0]!,state=server.service.store.state as any,createdAt=new Date().toISOString();
    // The question and its run are added behind the service's back, so the change names them: they are stored (a question
    // needs its run), and the broadcast carries them to the open task (an answered question is not part of the live state).
    const run={id:'run_info',taskId:task.id,provider:'claude',status:'completed',startedAt:createdAt,finishedAt:createdAt,exitCode:0,executionMode:'native',pendingCommands:[],continuation:0,terminalMode:'stream'};
    const question={id:'question_info',runId:'run_info',taskId:task.id,kind:'question',status:'answered',text:'Which branch?',answer:'main',createdAt,answeredAt:createdAt};
    state.runs.push(run);state.questions.push(question);(server.service as unknown as {broadcaster:{changed(change:unknown):void}}).broadcaster.changed({runs:[run],questions:[question]});
    server.service.updateTask(task.id,{priority:1});
    await wait(()=>expect(element('.issue-main').textContent).toContain('Which branch?'));
    expect(window.document.querySelector('#info-conversation-host')).toBeNull();
  });
  it('closes a finished task with its reply or completion summary, not the agent\'s last chat line', async () => {
    await createProject();await createTask('Final status');click('[data-detail-tab="info"]');
    const task=server.service.snapshot().tasks[0]!,state=server.service.store.state as any,journal=server.service.store.journal,createdAt=new Date().toISOString();
    const message=(id:string,authorType:string,text:string,runId:string)=>({id,taskId:task.id,agentId:null,authorName:authorType,authorType,text,runId,createdAt});
    const completed=(id:string,text:string,runId:string)=>({id,taskId:task.id,type:'completed',message:text,createdAt,runId});
    const finalStatus=()=>window.document.querySelector('.task-final-status .task-description')?.textContent?.trim();
    const refresh=(priority:number)=>{state.tasks.find((item:any)=>item.id===task.id).status='done';server.service.updateTask(task.id,{priority});};
    for(const entry of [message('m1','agent','Önce videoları inceleyeyim.','run_exit'),message('m2','system','Execution completed.','run_exit')])journal.appendMessage(entry as never);
    for(const entry of [completed('e1','Provider finished. Review the workspace and results.','run_exit')])journal.appendEvent(entry as never);
    refresh(1);
    await wait(()=>expect(finalStatus()).toBe('Önce videoları inceleyeyim.'));
    for(const entry of [message('m3','agent','Yine ilk mesaj.','run_summary'),message('m4','system','Özet metni','run_summary')])journal.appendMessage(entry as never);
    for(const entry of [completed('e2','Özet metni','run_summary')])journal.appendEvent(entry as never);
    refresh(2);
    await wait(()=>expect(finalStatus()).toBe('Özet metni'));
    state.runs.push({id:'run_reply',taskId:task.id,provider:'claude',status:'completed',startedAt:createdAt,finishedAt:createdAt,exitCode:0,executionMode:'native',pendingCommands:[],continuation:0,reply:'Ajanın yanıtı'});
    for(const entry of [message('m5','system','Başka özet','run_reply')])journal.appendMessage(entry as never);
    for(const entry of [completed('e3','Başka özet','run_reply')])journal.appendEvent(entry as never);
    refresh(3);
    await wait(()=>expect(finalStatus()).toBe('Ajanın yanıtı'));
  });
  it('shows task information without repeats: title edit, folded settings, usage chart, replies and dialogs', async () => {
    await createProject();await createTask('Info polish');click('[data-detail-tab="info"]');
    const task=server.service.snapshot().tasks[0]!,at=new Date().toISOString(),dialog=(rule:string)=>'☐ Kurulum\n\n```\nSunucuya kurayım mı?\n```\n\n1. Kur (Önerilen)\n2. Kurma\n3. Type something. '+rule+'\n4. Chat about this',reply='# Sonuç\n'+'satır\n'.repeat(10);
    expect(element('[data-info-more]').hasAttribute('open')).toBe(false);expect(element('[data-info-more] #info-scheduledAt')).not.toBeNull();expect(element('[data-info-more] #info-tags')).not.toBeNull();
    server.service.store.state.runs.push({id:'run_info',taskId:task.id,provider:'codex',status:'completed',startedAt:at,finishedAt:at,exitCode:0,executionMode:'native',pendingCommands:[],continuation:0,terminalMode:'stream',reply:reply.trim(),executionInfo:{model:'gpt-6.1-sol',cwd:'C:/very/long/path'},usage:{inputTokens:1000000,outputTokens:100000,cacheReadTokens:500000,cacheWriteTokens:0,totalTokens:1100000,costUsd:null,recordedAt:at}} as never);
    for(const [id,type,message] of [['q1','question',dialog('───')],['q2','question',dialog('─────')],['r1','reply',reply.trim()]])for(const entry of [{id,taskId:task.id,runId:'run_info',type,message,createdAt:at} as never])server.service.store.journal.appendEvent(entry as never);
    broadcastEdits();
    await wait(()=>expect(window.document.querySelectorAll('.issue-panel .usage-breakdown-bar').length).toBeGreaterThan(0));
    const usagePanel=element('#issue-usage-title').closest('.issue-panel')!;
    expect(usagePanel.querySelector('.context-map')).toBeNull();
    expect([...usagePanel.querySelectorAll('.usage-breakdown-row[data-kind]')].map(row=>row.getAttribute('data-kind'))).toEqual(['input','cache-read','output']);
    expect(usagePanel.querySelector<HTMLElement>('[data-kind=output] .usage-breakdown-bar i')!.style.width).toMatch(/^9\.09/);
    expect(element('#issue-usage-title').closest('.issue-panel')!.textContent).not.toContain('$');
    expect(element('[data-activity-id="q1"] .task-activity-question').textContent).toContain('Sunucuya kurayım mı?');expect(element('[data-activity-id="q1"]').textContent).not.toContain('Type something');
    expect(window.document.querySelector('[data-activity-id="q2"]')).toBeNull();
    const fold=element('[data-activity-fold="r1"]');expect(fold.querySelector('h1,h2,h3,h4')).not.toBeNull();expect(fold.classList.contains('is-open')).toBe(false);
    expect(element('[data-run-summary="run_info"] .run-summary-body').querySelector('.cv-markdown')).toBeNull();    expect(element('[data-execution-cwd] .copy-field').getAttribute('title')).toBe('C:/very/long/path');
    click('#task-detail-title button');const input=element<HTMLInputElement>('#task-title-edit');input.value='Yeni başlık';input.dispatchEvent(new window.KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true}) as unknown as Event);
    await wait(()=>expect(server.service.task(task.id).title).toBe('Yeni başlık'));
  });
  it('keeps the Files toggle clickable inside the new task dialog without dismissing the draft', async () => {
    await createProject();click('#create-task');
    const toggle=element<HTMLButtonElement>('#files-toggle');
    expect(toggle.closest('.modal-header')).toBe(element('.modal-header'));
    click('#files-toggle');
    await wait(()=>expect(element('#files-panel').hidden).toBe(false));
    expect(element('#modal').hasAttribute('open')).toBe(true);
    expect(element('#task-editor-form')).toBeTruthy();
    element<HTMLButtonElement>('#close-modal').click();
    expect(toggle.parentElement).toBe(element('.topbar-right'));
  });
  it('minimizes a new task on outside click and resumes the same draft after using another dialog', async () => {
    await createProject();click('#create-task');input('#field-title','Unfinished task');input('#field-description','Keep this description');
    const form=element('#task-editor-form');(element('#task-advanced') as HTMLDetailsElement).open=true;input('#field-priority','3');
    element('#field-description').focus();element<HTMLTextAreaElement>('#field-description').setSelectionRange(3,7);element('#task-editor-scroll').scrollTop=120;
    element('#modal').dispatchEvent(new window.MouseEvent('click',{bubbles:true,clientX:-10,clientY:-10}) as unknown as Event);
    expect(element('#modal').hasAttribute('open')).toBe(false);expect(element('#restore-task-draft').textContent).toContain('Devam et');expect(server.service.snapshot().tasks).toHaveLength(0);
    click('#create-project');expect(element('#modal h2').textContent).toBe('Yeni proje');click('#close-modal');click('#restore-task-draft');
    expect(element('#task-editor-form')).toBe(form);expect(element<HTMLInputElement>('#field-title').value).toBe('Unfinished task');expect(element<HTMLTextAreaElement>('#field-description').value).toBe('Keep this description');expect(element<HTMLDetailsElement>('#task-advanced').open).toBe(true);expect(element<HTMLSelectElement>('#field-priority').value).toBe('3');expect(window.document.activeElement).toBe(element('#field-description'));
    expect(element<HTMLTextAreaElement>('#field-description').selectionStart).toBe(3);expect(element<HTMLTextAreaElement>('#field-description').selectionEnd).toBe(7);expect(element('#task-editor-scroll').scrollTop).toBe(120);
    element('#modal').dispatchEvent(new window.KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}) as unknown as Event);click('#create-task');expect(element('#task-editor-form')).toBe(form);
    submit('#task-editor-form');await wait(()=>expect(server.service.snapshot().tasks).toHaveLength(1));await wait(()=>expect(element('#modal').hasAttribute('open')).toBe(false));
    expect(server.service.snapshot().tasks[0]).toMatchObject({title:'Unfinished task',description:'Keep this description',priority:3});expect(window.document.querySelector('#restore-task-draft')).toBeNull();
    click('#create-task');expect(element<HTMLInputElement>('#field-title').value).toBe('');click('[data-action="close-modal"]');expect(window.document.querySelector('#restore-task-draft')).toBeNull();
  });
  it('starts from the production bundle with the board, plugins and plugin themes working', async () => {
    const bundle=join(directory,'ui-bundle');await buildUiBundle(fileURLToPath(new URL('../',import.meta.url)),bundle);
    const builtHtml=await readFile(join(bundle,'index.html'),'utf8');
    expect(builtHtml).toMatch(/<template id="terminal-assets">[\s\S]*?src="\/vendor\/xterm\.js\?v=/);
    expect(builtHtml).toMatch(/<template id="markdown-assets">[\s\S]*?src="\/vendor\/purify\.js\?v=/);
    vi.stubEnv('AIWS_UI_TEST_BUNDLE',bundle);await remountRenderer({'aiws.sidebar-width':'222'});
    expect(window.document.documentElement.style.getPropertyValue('--sidebar-width')).toBe('222px');
    // The page runs the minified bundle, not the separate files.
    expect(window.eval('String(applyState)')).not.toContain('\n');
    await createProject();
    await wait(() => expect(window.eval('typeof AIWSPlugins.list')).toBe('function'));
    window.eval(`AIWSPlugins.activate({id:'acme.bundle'},{activate(aiws){window.__bundleAiws=aiws;
      aiws.sidebar.addItem({id:'stats',label:'İstatistik',icon:'check',page:'stats'});
      aiws.pages.register({id:'stats',title:'Paket',render(container){container.innerHTML='<p id="bundle-plugin-page">ok</p>';}});
      aiws.themes.register({id:'night',name:'Gece',dark:{surface:'#101010'},light:{accent:'#aa0055'}});
    }})`);
    click('[data-plugin-nav="acme.bundle/stats"]');
    await wait(() => expect(element('#bundle-plugin-page').textContent).toBe('ok'));
    window.eval(`window.__bundleAiws.themes.apply('night')`);
    expect(window.document.documentElement.dataset.pluginTheme).toBe('acme.bundle/night');
    expect(element('#plugin-theme-style').textContent).toContain('--surface:#101010');
  });
  it('saves the typed new task on the server so a reload or restart resumes it', async () => {
    await createProject();click('#create-task');edit('#field-title','Crash safe');edit('#field-description','Typed before the freeze');
    await wait(()=>expect(server.service.taskDraft.get()).toMatchObject({title:'Crash safe',description:'Typed before the freeze'}));
    // A reload drops the editor and every in-page draft; only the server copy remains.
    element<HTMLDialogElement>('#modal').close();window.eval('savedTaskDraft=null;void loadSavedTaskDraft();');
    await wait(()=>expect(element('#restore-task-draft').textContent).toContain('Devam et'));
    click('#restore-task-draft');
    expect(element<HTMLInputElement>('#field-title').value).toBe('Crash safe');expect(element<HTMLTextAreaElement>('#field-description').value).toBe('Typed before the freeze');expect(window.document.querySelector('#restore-task-draft')).toBeNull();
    submit('#task-editor-form');await wait(()=>expect(server.service.snapshot().tasks).toHaveLength(1));
    await wait(()=>expect(server.service.taskDraft.get()).toBeNull());
    click('#create-task');expect(element<HTMLInputElement>('#field-title').value).toBe('');edit('#field-title','Thrown away');
    await wait(()=>expect(server.service.taskDraft.get()).toMatchObject({title:'Thrown away'}));
    click('#close-modal');await wait(()=>expect(server.service.taskDraft.get()).toBeNull());
  });
  it('closes creation without opening task details and only offers create-another for new tasks', async () => {
    await createProject();click('#create-task');
    expect(element<HTMLInputElement>('#task-create-another').checked).toBe(false);
    expect(element('#task-create-another').closest('.modal-footer')).not.toBeNull();
    input('#field-title','Created quietly');submit('#task-editor-form');
    await wait(()=>expect(element('#modal').hasAttribute('open')).toBe(false));
    await wait(()=>expect(window.document.querySelectorAll('.task-card')).toHaveLength(1));
    expect(element('#task-panel').hidden).toBe(true);
    click('[data-open-task]');expect(window.document.querySelector('[data-action="edit-task"]')).toBeNull();click('[data-detail-tab="info"]');
    expect(element('#modal').hasAttribute('open')).toBe(false);
    commit('#info-title','Edited quietly');
    await wait(()=>expect(server.service.snapshot().tasks[0]?.title).toBe('Edited quietly'));
    expect(element('#task-panel').hidden).toBe(false);await wait(()=>expect(element('#task-detail-title').textContent).toBe('Edited quietly'));
  });
  it('edits every task field inline from the Bilgiler tab and persists each through the API', async () => {
    await withLibrary();
    const skill=server.service.catalog.createSkill({name:'Inline skill',content:'# Skill',files:[]});const agent=server.service.catalog.createAgent({name:'Inline agent',provider:'claude',model:'sonnet'});
    await createProject();const project=server.service.snapshot().projects[0]!;const workflow=server.service.workflows.create({name:'Inline workflow',steps:[{id:'one',name:'Implement',agentId:agent.id,instructions:'',condition:'always'}]});
    await createTask('Inline fields');const id=server.service.snapshot().tasks[0]!.id,saved=()=>server.service.task(id);
    click('[data-detail-tab="info"]');
    for(const selector of ['#info-title','#info-priority','#detail-status','#info-agentId','#info-model-trigger','#info-provider','#info-model-choice','#info-tags','#info-blocked-search','#info-workflowId','#info-workflowRequested','#info-baseBranch','#info-deployRequested','#info-autoMerge','input[name="info-skillIds"]'])expect(window.document.querySelector(selector),selector).not.toBeNull();
    expect(element('.issue-sidebar').textContent).toContain('Ayrıntılar');expect(element('.issue-timestamps').textContent).toContain(id);
    // The interface comes from the run itself; the info tab no longer offers a picker.
    expect(window.document.querySelector('#info-terminalMode')).toBeNull();
    commit('#info-tags','frontend, polish');await wait(()=>expect(saved().tags).toEqual(['frontend','polish']));
    // Tags become project labels and show as removable chips.
    await wait(()=>expect(server.service.project(project.id).labels?.map(label=>label.name)).toEqual(['frontend','polish']));
    await wait(()=>expect(element('[data-info-row="tags"] .label-chips').textContent).toContain('polish'));
    commit('#info-tags','Frontend, deploy');await wait(()=>expect(saved().tags).toEqual(['frontend','polish','deploy']));
    await wait(()=>expect(window.document.querySelector('[data-info-remove-tag="deploy"]')).not.toBeNull());click('[data-info-remove-tag="deploy"]');await wait(()=>expect(saved().tags).toEqual(['frontend','polish']));
    commit('#info-provider','claude');await wait(()=>expect(saved().providerOverride).toBe('claude'));
    await wait(()=>expect([...element<HTMLSelectElement>('#info-model-choice').options].map(option=>option.value)).toContain('claude-opus-5-5'));commit('#info-model-choice','claude-opus-5-5');await wait(()=>expect(saved().model).toBe('claude-opus-5-5'));
    await wait(()=>expect(element<HTMLInputElement>('#info-model').value).toBe('claude-opus-5-5'));commit('#info-reasoningEffort','high');await wait(()=>expect(saved()).toMatchObject({model:'claude-opus-5-5',reasoningEffort:'high'}));
    commit('#info-model-choice','__custom__');expect(element<HTMLInputElement>('#info-model').hidden).toBe(false);edit('#info-model','gateway/custom');await wait(()=>expect(saved().model).toBe('gateway/custom'));
    commit('#info-agentId',agent.id);await wait(()=>expect(saved()).toMatchObject({agentId:agent.id,provider:'claude'}));expect(saved().providerOverride).toBeUndefined();
    await wait(()=>expect(element('#info-model-choice option[value=""]').textContent).toContain('sonnet'));
    element<HTMLInputElement>(`input[name="info-skillIds"][value="${skill.id}"]`).checked=true;commit(`input[name="info-skillIds"][value="${skill.id}"]`);await wait(()=>expect(saved().skillIds).toEqual([skill.id]));
    commit('#info-workflowId',workflow.id);await wait(()=>expect(saved().workflowId).toBe(workflow.id));
    element<HTMLInputElement>('#info-workflowRequested').checked=true;commit('#info-workflowRequested');await wait(()=>expect(saved().workflowRequested).toBe(true));
    element<HTMLInputElement>('#info-deployRequested').checked=true;commit('#info-deployRequested');await wait(()=>expect(saved().requestedActions).toEqual(['deploy']));
    element<HTMLInputElement>('#info-autoMerge').checked=true;commit('#info-autoMerge');await wait(()=>expect(saved().autoMerge).toBe(true));
    commit('#info-priority','1');await wait(()=>expect(saved().priority).toBe(1));
    commit('#detail-status','review');await wait(()=>expect(saved().status).toBe('review'));commit('#detail-status','backlog');await wait(()=>expect(saved().status).toBe('backlog'));
    commit('#info-baseBranch','');await wait(()=>expect(element('#info-save-status').textContent).toContain('boş bırakılamaz'));
    // A task with a description may have an empty title; cards then show a description excerpt.
    commit('#info-title','');await wait(()=>expect(saved().title).toBe(''));
    // The description editor survives live updates and saves only on explicit save.
    click('[data-info-edit-description]');input('#info-description','## Inline description\n\nAccepted');server.service.updateTask(id,{priority:2});await wait(()=>expect(saved().priority).toBe(2));
    await new Promise(resolve=>setTimeout(resolve,100));expect(element<HTMLTextAreaElement>('#info-description').value).toBe('## Inline description\n\nAccepted');
    element('#info-description').dispatchEvent(new window.KeyboardEvent('keydown',{key:'Enter',ctrlKey:true,bubbles:true,cancelable:true}) as unknown as Event);
    await wait(()=>expect(saved().description).toBe('## Inline description\n\nAccepted'));await wait(()=>expect(element('.task-description h4').textContent).toBe('Inline description'));
    click('[data-info-edit-description]');input('#info-description','Discard me');element('#info-description').dispatchEvent(new window.KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}) as unknown as Event);
    expect(element('#task-panel').hidden).toBe(false);await wait(()=>expect(window.document.querySelector('#info-description')).toBeNull());expect(saved().description).toBe('## Inline description\n\nAccepted');
    commit('#info-provider','command');await wait(()=>expect(window.document.querySelector('#info-executable')).not.toBeNull());expect(saved().provider).toBe('claude');
    input('#info-args','["-e","process.exit(0)"]');commit('#info-executable',process.execPath);await wait(()=>expect(saved()).toMatchObject({provider:'command',command:{executable:process.execPath,args:['-e','process.exit(0)']}}));
    expect(project.id).toBe(saved().projectId);
  },30000);

  it('creates a task with Ctrl+Enter while preserving validation and ordinary Enter', async () => {
    await createProject();click('#create-task');
    const keydown=(selector:string,options:KeyboardEventInit={})=>{
      const event=new window.KeyboardEvent('keydown',{key:'Enter',ctrlKey:true,bubbles:true,cancelable:true,...options});
      element(selector).dispatchEvent(event as unknown as Event);return event;
    };
    const create=vi.spyOn(server.service,'createTask');
    expect(keydown('#field-title').defaultPrevented).toBe(true);
    // The title is optional, so an empty form reaches the server, which rejects it without a description.
    await wait(()=>expect(element('.form-error').textContent).toContain('description'));
    expect(server.service.snapshot().tasks).toHaveLength(0);expect(element('#modal').hasAttribute('open')).toBe(true);create.mockClear();
    input('#field-title','Keyboard task');input('#field-description','First line\nSecond line');
    expect(keydown('#field-description',{ctrlKey:false}).defaultPrevented).toBe(false);
    expect(keydown('#field-description',{isComposing:true}).defaultPrevented).toBe(false);
    expect(keydown('#field-description',{repeat:true}).defaultPrevented).toBe(false);
    expect(create).not.toHaveBeenCalled();
    expect(keydown('#field-description').defaultPrevented).toBe(true);
    keydown('#field-description');
    await wait(()=>expect(element('#modal').hasAttribute('open')).toBe(false));
    expect(create).toHaveBeenCalledTimes(1);
    expect(server.service.snapshot().tasks).toHaveLength(1);
    expect(server.service.snapshot().tasks[0]).toMatchObject({title:'Keyboard task',description:'First line\nSecond line'});
  });

  it('resets the entire editor after successful creation and supports consecutive tasks until unchecked', async () => {
    await createProject();click('#create-task');
    element<HTMLInputElement>('#task-create-another').checked=true;
    input('#field-title','First task');input('#field-description','First description');
    input('#field-tags','frontend');input('#field-priority','3');
    element('#task-advanced').setAttribute('open','');
    submit('#task-editor-form');submit('#task-editor-form');
    await wait(()=>expect(element<HTMLInputElement>('#field-title').value).toBe(''));
    expect(server.service.snapshot().tasks).toHaveLength(1);
    expect(element('#modal').hasAttribute('open')).toBe(true);
    expect(element('#task-panel').hidden).toBe(true);
    expect(element<HTMLInputElement>('#task-create-another').checked).toBe(true);
    expect(element<HTMLInputElement>('#field-description').value).toBe('');
    expect(element<HTMLInputElement>('#field-tags').value).toBe('');
    expect(element<HTMLSelectElement>('#field-priority').value).toBe('2');
    expect(element('#task-advanced').hasAttribute('open')).toBe(false);
    expect(window.document.activeElement).toBe(element('#field-description'));
    input('#field-title','Second task');submit('#task-editor-form');
    await wait(()=>expect(element<HTMLInputElement>('#field-title').value).toBe(''));
    expect(server.service.snapshot().tasks).toHaveLength(2);
    input('#field-title','Last task');element<HTMLInputElement>('#task-create-another').checked=false;
    submit('#task-editor-form');
    await wait(()=>expect(element('#modal').hasAttribute('open')).toBe(false));
    expect(server.service.snapshot().tasks.map(task=>task.title).sort()).toEqual(['First task','Last task','Second task']);
    expect(element('#task-panel').hidden).toBe(true);
    click('#create-task');expect(element<HTMLInputElement>('#task-create-another').checked).toBe(false);
  });

  it('preserves the create-another draft and checkbox when saving fails', async () => {
    await createProject();click('#create-task');
    element<HTMLInputElement>('#task-create-another').checked=true;
    input('#field-title','Keep this draft');input('#field-description','Keep description');
    const create=vi.spyOn(server.service,'createTask').mockImplementationOnce(()=>{throw new Error('Creation failed');});
    submit('#task-editor-form');
    await wait(()=>expect(element('.form-error').textContent).toContain('Creation failed'));
    expect(element('#modal').hasAttribute('open')).toBe(true);
    expect(element<HTMLInputElement>('#field-title').value).toBe('Keep this draft');
    expect(element<HTMLInputElement>('#field-description').value).toBe('Keep description');
    expect(element<HTMLInputElement>('#task-create-another').checked).toBe(true);
    expect(server.service.snapshot().tasks).toHaveLength(0);
    create.mockRestore();submit('#task-editor-form');
    await wait(()=>expect(element<HTMLInputElement>('#field-title').value).toBe(''));
    expect(server.service.snapshot().tasks).toHaveLength(1);
  });

  it('defaults new tasks to the project source branch and saves an explicit source selection', async () => {
    click('#create-project'); input('#field-name', 'Branch project'); input('#field-repositoryPath', directory);
    expect(element<HTMLInputElement>('#field-defaultBranch').value).toBe('main');
    input('#field-defaultBranch', 'release'); submit('#modal form');
    await wait(() => expect(element('#breadcrumb-project').textContent).toBe('Branch project'));
    expect(server.service.snapshot().projects[0]?.defaultBranch).toBe('release');
    click('#create-task'); expect(element<HTMLInputElement>('#field-baseBranch').value).toBe('release');
    input('#field-title', 'Selected source'); input('#field-baseBranch', 'feature/source'); submit('#modal form');
    await wait(() => expect(server.service.snapshot().tasks).toHaveLength(1));
    expect(server.service.snapshot().tasks[0]?.baseBranch).toBe('feature/source');
    await wait(() => expect(element('#modal').hasAttribute('open')).toBe(false));
  });

  it('walks the new project steps, reviews the choices and creates the project with starter labels', async () => {
    click('#create-project'); expect(element('#new-project-tab-general').getAttribute('aria-selected')).toBe('true'); expect(element<HTMLButtonElement>('#new-project-back').disabled).toBe(true);
    submit('#modal form'); await wait(() => expect(element('.form-error').textContent).not.toBe('')); expect(server.service.snapshot().projects).toHaveLength(0);
    input('#field-name', 'Wizard project'); input('#field-repositoryPath', directory);
    click('#new-project-next'); expect(element('#new-project-panel-git').hidden).toBe(false); expect(element('#new-project-panel-general').hidden).toBe(true); expect(element('#new-project-tab-general').classList.contains('is-complete')).toBe(true);
    click('#new-project-tab-labels'); click('#new-project-label-presets'); input('#new-project-label-name', 'frontend'); click('#new-project-label-add');
    expect(element('#new-project-labels-list').textContent).toContain('frontend'); expect(element('#new-project-labels-list').textContent).toContain('bug');
    click('#new-project-next'); expect(element('#new-project-panel-review').hidden).toBe(false); expect(element<HTMLButtonElement>('#new-project-next').hidden).toBe(true);
    expect(element('#new-project-summary').textContent).toContain('Wizard project'); expect(element('#new-project-summary').textContent).toContain(directory); expect(element('#new-project-summary').textContent).toContain('Yerel proje');
    click('[data-new-project-edit="general"]'); expect(element('#new-project-panel-general').hidden).toBe(false);
    submit('#modal form'); await wait(() => expect(server.service.snapshot().projects).toHaveLength(1));
    expect(server.service.snapshot().projects[0]?.labels?.map(label => label.name)).toEqual(['bug', 'enhancement', 'documentation', 'question', 'frontend']);
    await wait(() => expect(element('#modal').hasAttribute('open')).toBe(false));
  });

  it('clones a repository URL from the new project dialog, picked from a code host that lists repositories', async () => {
    server.service.codeHosts.register('test.lister',{id:'lister',name:'Lister',repositories:{fromRemote:()=>null,detect:async()=>({repository:null}),list:async()=>[{repository:'acme/app',url:'https://lister.test/acme/app.git',private:true},{repository:'acme/docs',url:'https://lister.test/acme/docs.git'}]}});
    server.service.pluginsChanged();await wait(()=>expect(window.eval('repositoryListHosts().map(host=>host.id)')).toContain('lister'));
    const clone=vi.spyOn(server.service,'cloneProject').mockImplementation(async (body)=>server.service.createProject({name:(body as {name:string}).name,repositoryPath:directory}));
    const change=(selector: string, type='change')=>element(selector).dispatchEvent(new window.Event(type,{bubbles:true}) as unknown as Event);
    click('#create-project');
    // The folder is the default source; the clone fields are neither shown nor validated until chosen.
    expect(element('.repository-folder-field').hidden).toBe(false);expect(element<HTMLInputElement>('#field-cloneUrl').disabled).toBe(true);
    element<HTMLInputElement>('input[name="projectSource"][value="clone"]').checked=true;change('input[name="projectSource"][value="clone"]');
    expect(element('.repository-folder-field').hidden).toBe(true);expect(element<HTMLInputElement>('#field-repositoryPath').disabled).toBe(true);expect(element<HTMLInputElement>('#field-cloneUrl').disabled).toBe(false);
    click('[data-clone-host="lister"]');await wait(()=>expect(element('#clone-repository-browser').textContent).toContain('acme/docs'));
    expect(element('#clone-repository-browser').textContent).toContain('Gizli');
    input('[data-clone-filter]','app');change('[data-clone-filter]','input');expect(element('#clone-repository-browser').textContent).not.toContain('acme/docs');
    click('[data-clone-repository="https://lister.test/acme/app.git"]');
    expect(element<HTMLInputElement>('#field-cloneUrl').value).toBe('https://lister.test/acme/app.git');expect(element<HTMLInputElement>('#field-name').value).toBe('app');expect(element('#clone-repository-browser').hidden).toBe(true);
    // Branches come from the clone: worktrees stay on and the main branch is the one the repository's HEAD names.
    click('#new-project-tab-git');expect(element('#field-mainBranch').textContent).toBe('Klonlanan deponun varsayılan branch’i');expect(element<HTMLInputElement>('input[name="useWorktree"]').checked).toBe(true);
    input('#field-cloneFolder','my-app');click('#new-project-tab-review');
    expect(element('#new-project-summary').textContent).toContain('Klonlanacak depo');expect(element('#new-project-summary').textContent).toContain('https://lister.test/acme/app.git');expect(element('#new-project-summary').textContent).toContain('my-app');
    submit('#modal form');await wait(()=>expect(clone).toHaveBeenCalledTimes(1));
    const body=clone.mock.calls[0]![0] as Record<string, unknown>;
    expect(body).toMatchObject({name:'app',clone:{url:'https://lister.test/acme/app.git',folder:'my-app'}});
    for(const key of ['repositoryPath','defaultBranch','mainBranch','useWorktree'])expect(body,key).not.toHaveProperty(key);
    await wait(()=>expect(element('#modal').hasAttribute('open')).toBe(false));
  });

  it('onboards many repositories of a code host at once from the new project dialog and follows the job', async () => {
    server.service.codeHosts.register('test.bulk',{id:'bulk',name:'Bulk',repositories:{fromRemote:()=>null,detect:async()=>({repository:null}),list:async()=>[{repository:'acme/api',url:'https://bulk.test/acme/api.git'},{repository:'acme/web',url:'https://bulk.test/acme/web.git',private:true},{repository:'other/docs',url:'https://bulk.test/other/docs.git',archived:true}]}});
    server.service.pluginsChanged();await wait(()=>expect(window.eval('repositoryListHosts().map(host=>host.id)')).toContain('bulk'));
    const item=(repository: string, status: string, extra={})=>({repository,url:`https://bulk.test/${repository}.git`,status,...extra});
    const job={id:'onboarding_ui',name:'2 repositories from Bulk',host:'bulk',source:'request',status:'running',createdAt:'2026-12-16T00:00:00Z',concurrency:3,connect:true,counts:{queued:1,running:1,created:0,skipped:0,failed:0,cancelled:0},items:[item('acme/api','running'),item('acme/web','queued')]};
    const done={...job,status:'done',counts:{queued:0,running:0,created:1,skipped:0,failed:1,cancelled:0},items:[item('acme/api','created',{projectName:'api',connected:true,warnings:['Bulk connection: <b>later</b>']}),item('acme/web','failed',{message:'Could not clone https://bulk.test/acme/web.git.'})]};
    const start=vi.spyOn(server.service.onboarding,'start').mockResolvedValue(job as never);
    vi.spyOn(server.service.onboarding,'job').mockReturnValue(done as never);
    const change=(selector: string, type='change')=>element(selector).dispatchEvent(new window.Event(type,{bubbles:true}) as unknown as Event);
    click('#create-project');
    element<HTMLInputElement>('input[name="projectSource"][value="clone"]').checked=true;change('input[name="projectSource"][value="clone"]');
    click('[data-action="onboard-repositories"][data-host="bulk"]');
    await wait(()=>expect(element('#onboarding-list').textContent).toContain('acme/web'));
    expect(element('#modal-title').textContent).toBe('Depoları toplu ekle');
    expect(element('#onboarding-list').textContent).toContain('Gizli');expect(element('#onboarding-list').textContent).toContain('Arşivli');
    input('#onboarding-filter','acme');change('#onboarding-filter','input');expect(element('#onboarding-list').textContent).not.toContain('other/docs');
    element<HTMLInputElement>('#onboarding-select-all').checked=true;change('#onboarding-select-all');
    expect(element('#onboarding-status').textContent).toContain('2 seçili');
    input('#onboarding-maxConcurrent','2');element<HTMLInputElement>('#onboarding-connect').checked=true;
    submit('#modal form');await wait(()=>expect(start).toHaveBeenCalledTimes(1));
    expect(start.mock.calls[0]![0]).toEqual({host:'bulk',repositories:['acme/api','acme/web'],defaults:{maxConcurrent:2},connect:true});
    await wait(()=>expect(element('#onboarding-job-summary').textContent).toContain('1 eklendi'));
    expect(element('#onboarding-job-items').textContent).toContain('acme/api → api');expect(element('#onboarding-job-items').textContent).toContain('Could not clone');
    // Messages from the server are text, never markup.
    expect(element('#onboarding-job-items').querySelector('b')).toBeNull();expect(element('#onboarding-job-items').textContent).toContain('<b>later</b>');
    expect(element<HTMLButtonElement>('#onboarding-job-cancel').hidden).toBe(true);
    click('#close-modal');
  });

  it('turns opt-in repository discovery on from the bulk onboarding dialog', async () => {
    server.service.codeHosts.register('test.scan',{id:'scan',name:'Scan',repositories:{fromRemote:()=>null,detect:async()=>({repository:null}),list:async()=>[]}});
    server.service.pluginsChanged();await wait(()=>expect(window.eval('repositoryListHosts().map(host=>host.id)')).toContain('scan'));
    window.eval("openRepositoryOnboarding('scan')");
    click('[data-action="repository-discovery"]');
    expect(element('#modal-title').textContent).toBe('Otomatik depo keşfi');expect(element<HTMLButtonElement>('#discovery-scan').disabled).toBe(true);
    // The dialog preselects the host it was opened for. happy-dom selects the wrong option of a parsed select with three
    // or more options (the built-in GitHub and Azure DevOps hosts list repositories too), so the test reads the markup.
    expect(element('#discovery-host option[selected]').getAttribute('value')).toBe('scan');element<HTMLSelectElement>('#discovery-host').value='scan';
    element<HTMLInputElement>('#discovery-enabled').checked=true;input('#discovery-interval','15');input('#discovery-topic','aiws');
    submit('#modal form');
    await wait(()=>expect(server.service.snapshot().settings.repositoryDiscovery).toEqual({host:'scan',intervalMinutes:15,topic:'aiws'}));
  });

  it('keeps an in-flight AI workspace request alive across views and dialogs without creating tasks', async () => {
    await createProject();let resolveDraft!: (value: unknown) => void;
    const draft=vi.spyOn(server.service,'draft').mockImplementation(()=>new Promise(resolve=>{resolveDraft=resolve;}) as never);
    click('#ai-create-task');expect(element('#ai-sheet').hidden).toBe(false);expect(element('#ai-workspace').closest('#ai-sheet')).not.toBeNull();expect(element('#ai-workspace').closest('#board')).toBeNull();expect(element('#ai-create-task').getAttribute('aria-pressed')).toBe('true');
    expect(element('#ai-draft-list').hidden).toBe(true);expect(element('#ai-empty').hidden).toBe(false);expect(element('#ai-empty').textContent).toContain('Ne hazırlayalım?');expect(window.document.activeElement?.id).toBe('ai-message');expect(element('#board').childElementCount).toBeGreaterThan(0);
    const css=await uiStyleSource();expect(css).toContain('#ai-attach{margin-right:auto}');expect(css).not.toContain('.ai-send{margin-left:auto}');
    sendAI('Prepare my task');await wait(()=>expect(draft).toHaveBeenCalledTimes(1));
    expect(draft.mock.calls[0]![1]).toMatchObject({mode:'workspace',message:'Prepare my task',messages:[],drafts:[]});
    expect(element('#ai-progress').hidden).toBe(false);expect(element<HTMLButtonElement>('#ai-send').disabled).toBe(true);expect(element('#ai-chat-log').textContent).toContain('Prepare my task');
    element('#ai-message').dispatchEvent(new window.KeyboardEvent('keydown',{key:'Escape',bubbles:true}) as unknown as Event);expect(element('#ai-sheet').hidden).toBe(true);expect(element('#ai-create-task').getAttribute('aria-pressed')).toBe('false');expect(element('#project-tab-ai-count').textContent).toBe('●');
    click('#create-project');input('#modal #field-description','Separate project description');
    resolveDraft({reply:'Draft ready while away',drafts:[{key:'d1',title:'Prepared task',description:'## Goal\n- **AI** task description',status:'backlog',dependsOn:[],dependsOnDrafts:[]}]});
    await wait(()=>expect(element('#project-tab-ai-count').textContent).toBe('1'));expect(element<HTMLTextAreaElement>('#modal #field-description').value).toBe('Separate project description');click('#close-modal');
    click('#ai-create-task');expect(element('#ai-chat-log').textContent).toContain('Draft ready while away');expect(element('[data-ai-draft="d1"] [data-ai-title]').textContent).toBe('Prepared task');expect(element('[data-ai-draft="d1"] [data-ai-summary]').textContent).toBe('AI task description');
    expect(element('#ai-draft-list').hidden).toBe(false);expect(element('#ai-progress').hidden).toBe(true);expect(element<HTMLButtonElement>('#ai-send').disabled).toBe(false);expect(server.service.snapshot().tasks).toHaveLength(0);
    click('#project-tab-terminal');expect(element('#ai-sheet').hidden).toBe(true);expect(element('#ai-create-task').hidden).toBe(true);
  });
  it('opens the prompt file named by a run bootstrap message', async () => {
    const project=server.service.createProject({name:'Prompt',repositoryPath:directory}),task=server.service.createTask({projectId:project.id,title:'Prompt view',provider:'claude'}),inputDirectory=join(directory,'prompt-input');
    await mkdir(inputDirectory);await writeFile(join(inputDirectory,'prompt.md'),'Task:\n<b>PROMPT_BODY</b>');
    server.service.store.state.runs.push({id:'run_prompt_ui',taskId:task.id,provider:'claude',status:'completed',startedAt:new Date().toISOString(),executionMode:'native',pendingCommands:[],continuation:0,terminalMode:'pty',inputDirectory} as never);
    const host=window.document.createElement('div');host.innerHTML=(window as any).AIWSConversation.markdown(`Read and follow the task instructions in ${join(inputDirectory,'..','runs','run_prompt_ui','input','prompt.md')}.`);window.document.body.append(host);
    (host.querySelector('button[data-run-prompt]') as unknown as HTMLButtonElement).click();
    await wait(()=>expect(element('#modal .run-prompt-preview pre').textContent).toBe('Task:\n<b>PROMPT_BODY</b>'));
    expect(element('#modal-title').textContent).toBe('Agenta verilen talimat');expect(element('#modal-description').textContent).toBe(join(inputDirectory,'prompt.md'));expect(window.document.querySelector('#modal b')).toBeNull();
  });

  let requestsInFlight = 0;
  const pageIdle = (): boolean => requestsInFlight === 0;
  // The app starts in English; these tests read the Turkish source texts unless a test asks for English.
  // setup runs on the new page before its scripts, as stubs of vendor libraries must.
  async function mountRenderer(options: Record<string,string> = {}, setup?: () => void): Promise<void> {
    const preferences={'aiws.language':'tr',...options};
    window = new Window({ url: server.url, settings: { disableCSSFileLoading: true, disableJavaScriptFileLoading: true } });
    // Node's fetch accepts only its own AbortSignal, so the page's happy-dom signal is relayed to a native one.
    // Requests are counted until their body is read, so closeWindow can let the page finish before closing it.
    window.fetch = (async (path: string | URL | Request, init?: RequestInit) => {
      const page = init?.signal, native = new AbortController();
      if (page?.aborted) native.abort(page.reason); else page?.addEventListener('abort', () => native.abort(page.reason), { once: true });
      requestsInFlight++;
      try {
        const response = await fetch(new URL(String(path), server.url), { ...init, signal: native.signal });
        if (path === '/api/events') return response;
        const body = await response.arrayBuffer();
        return new Response(response.status === 204 || response.status === 304 ? null : body, { status: response.status, statusText: response.statusText, headers: response.headers });
      } finally { requestsInFlight--; }
    }) as unknown as Window['fetch'];
    window.document.write(await readFile(new URL('../index.html', import.meta.url), 'utf8'));
    // The interface defaults to English; these tests read the Turkish source texts unless they ask for English.
    for(const [name,value] of Object.entries({'aiws.language':'tr',...preferences}))window.localStorage.setItem(name,value);
    setup?.();
    await runUiScripts(window);
    // Plugin modules load with import(), which this page cannot do; it imports the plugin's own file instead, as the browser would.
    (window as unknown as { AIWSPluginKit: { importModule(url: string): Promise<unknown> } }).AIWSPluginKit.importModule = importPluginModule;
    await wait(() => expect(element('#connection-label').textContent).toBe(preferences['aiws.language']==='en'?'Control center connected':'Kontrol merkezi bağlı'));
    // The GitHub plugin's interface (its connection form) is ready once its browser module has registered the code host.
    if ((await server.plugins.info('aiws.github')).enabled) await wait(() => expect(window.eval('AIWSPlugins.codeHostUiIds()')).toContain('github'));
  }
  /** A plugin's browser module (/plugins/<id>/<stamp>/<file>) imported from the plugin's folder. */
  async function importPluginModule(url: string): Promise<unknown> {
    const match = /^\/plugins\/([^/]+)\/[^/]+\/([^?#]+)/.exec(url);
    if (!match) throw new Error(`Not a plugin module: ${url}`);
    return import(pathToFileURL(join((await server.plugins.info(match[1]!)).directory, match[2]!)).href);
  }
  async function remountRenderer(preferences: Record<string,string> = {}): Promise<void> {
    await closeWindow(window, pageIdle);await mountRenderer(preferences);
  }
  // Agents, skills and workflows are off by default; tests of those features turn the library back on.
  const withLibrary = () => remountRenderer({'aiws.library':'on'});
  beforeEach(async () => {
    nativeEvidence={processes:[],owners:{}};
    directory = await mkdtemp(join(tmpdir(), 'aiws-ui-test-'));
    await mkdir(join(directory,'codex-history'),{recursive:true});await mkdir(join(directory,'claude-history'),{recursive:true});
    server = await startControlServer({ host: '127.0.0.1', port: 0, dataDir: everyProvider(join(directory, 'data')),tokenUsage:{home:directory,codexDir:join(directory,'codex-history'),claudeDir:join(directory,'claude-history')},history:{codexHome:join(directory,"codex-history"),claudeHome:join(directory,"claude-history")},skills:{home:join(directory,"skills-home")},liveSessions:{evidence:async()=>nativeEvidence},providerDetection:{home:directory,probe:async(executable:string)=>executable==='codex'?{path:join(directory,'bin','codex.cmd'),version:'codex-cli 9.9.9'}:{path:null,version:null}} });
    // These scenarios cover the GitHub controls too, which only show while the GitHub plugin is on.
    await server.plugins.update('aiws.github', { enabled: true });
    await mountRenderer();
  });
  afterEach(async () => {
    await closeWindow(window, pageIdle);
    await server.close();
    await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it('renders English forms and board labels while preserving Turkish task content', async () => {
    await closeWindow(window, pageIdle);
    await mountRenderer({'aiws.language':'en'});
    expect(window.document.documentElement.lang).toBe('en');
    expect(element('#settings-button').getAttribute('aria-label')).toBe('Settings');
    expect(element('#overview-nav').textContent).toContain('All projects');
    expect(element('#search').getAttribute('placeholder')).toBe('Search tasks…');
    expect(element('#create-project').getAttribute('aria-label')).toBe('New project');
    await createProject();
    const choose=vi.fn().mockResolvedValue({canceled:true});
    (window as unknown as {aiwsDesktop:unknown}).aiwsDesktop={chooseDirectory:choose};
    click('#project-tab-settings');expect(element('#settings-tab-general').textContent).toContain('General');click('#settings-choose-repository-folder');
    await wait(()=>expect(choose).toHaveBeenCalledWith({defaultPath:directory,language:'en'}));
    await wait(()=>expect(element<HTMLButtonElement>('#settings-choose-repository-folder').disabled).toBe(false));
    click('#project-tab-board');
    click('#create-task');
    expect(element('#modal h2').textContent).toBe('New task · Renderer QA');
    expect(element('#close-modal').getAttribute('aria-label')).toBe('Close dialog');
    expect(element('#field-title').getAttribute('placeholder')).toBe('If left empty, the first 50 characters of the description are used');
    input('#field-title','Yeni görev'); input('#field-description','Açıklama: Türkçe içerik'); submit('#modal form');
    await wait(()=>expect(element('.task-card h3').textContent).toBe('Yeni görev'));
    expect(element('.task-card .card-description').textContent).toBe('Açıklama: Türkçe içerik');
    expect(element('.task-status-chip').textContent).toBe('Backlog');
    expect(server.service.snapshot().tasks[0]?.description).toBe('Açıklama: Türkçe içerik');
    click('#settings-button');
    expect(element('#modal').hasAttribute('open')).toBe(false);
    expect(element('#breadcrumb-project').textContent).toBe('Settings');
    expect(element('#settings-page').textContent).toContain('Default provider');
    expect(element('#settings-tab-providers').textContent).toContain('Providers');
    click('#settings-tab-execution');expect([...element<HTMLSelectElement>('#field-executionMode').options].map(option=>option.textContent)).toEqual(['This system (native)','Docker container','Kubernetes Job']);
    click('#token-countdown');
    await wait(()=>expect(element('#token-usage-detail').textContent).toContain('No usage data'));
    expect(element('#modal h2').textContent).toBe('Token and quota usage');
  });


  it('creates tasks in the selected backlog or ready column and hides other creation buttons', async () => {
    await createProject();
    // Keep ready tasks queued so persistence can be checked without starting a provider.
    server.service.catalog.createAgent({name:'Unavailable worker',provider:'codex',enabled:false});
    for(const status of ['running','review','done']) {
      expect(window.document.querySelector(`[data-drop-status="${status}"] [data-new-status]`)).toBeNull();
    }
    for(const status of ['backlog','ready']) {
      for(const button of ['.column-header [data-new-status]','.add-card']) {
        click(`[data-drop-status="${status}"] ${button}`);
        expect(element<HTMLSelectElement>('#field-status').value).toBe(status);
        const title=`${status} from ${button}`;
        input('#field-title',title);submit('#modal form');
        await wait(()=>expect(element('#modal').hasAttribute('open')).toBe(false));
        await wait(()=>expect(server.service.snapshot().tasks.find(task=>task.title===title)?.status).toBe(status));
      }
    }
    click('#create-task');expect(element<HTMLSelectElement>('#field-status').value).toBe('backlog');click('#close-modal');
  });

  it('keeps every status column header sticky while each column scrolls, even for empty columns', async () => {
    await createProject();
    for(const status of ['backlog','ready','running','review','done']) {
      const column=element(`[data-drop-status="${status}"]`);
      expect(column.parentElement?.id).toBe('board');expect(column.classList.contains('column')).toBe(true);
      expect(column.firstElementChild?.classList.contains('column-header')).toBe(true);
    }
    const css=await uiStyleSource(),board=css.match(/\.board:has\(>\.column\)\{[^}]*\}/)?.[0]??'';
    expect(board).toContain('overflow-y:hidden');expect(board).toContain('display:grid');expect(board).toContain('align-items:stretch');
    // Columns fill the board height and scroll their own cards, so every header stays visible.
    expect(board).toContain('grid-template-rows:minmax(0,1fr)');expect(css).toContain('.board>.column{width:auto;max-width:none;min-height:0;margin-top:14px;padding-top:0;overflow-y:auto}');
    expect(css).toContain('.board>.column>.column-header{position:sticky;top:0;z-index:2;background:var(--column);margin:0 -6px');
  });

  it('gathers tasks that wait on the user in their own column and drops review for auto-merge projects', async () => {
    await createProject();
    const projectId=server.service.snapshot().projects[0]!.id;
    // The column stays visible even while it is empty.
    expect(window.document.querySelectorAll('[data-board-column="needs"] [data-open-task]')).toHaveLength(0);
    expect(element('[data-board-column="needs"]')).toBeTruthy();
    const asking=server.service.createTask({projectId,title:'Asked a question'}),failed=server.service.createTask({projectId,title:'Broke down',status:'failed'});
    Object.assign(server.service.store.state.tasks.find(task=>task.id===asking.id)!,{status:'waiting'});
    broadcastEdits();
    await wait(()=>expect(window.document.querySelectorAll('[data-board-column="needs"] [data-open-task]')).toHaveLength(2));
    for(const id of [asking.id,failed.id])expect(window.document.querySelector(`[data-board-column="running"] [data-open-task="${id}"]`)).toBeNull();
    // Nothing can be moved into the waiting column by hand; only the agent puts tasks there.
    expect(element('[data-board-column="needs"]').hasAttribute('data-drop-status')).toBe(false);
    expect(element('[data-board-column="needs"] .column-header').textContent).toContain('Seni bekliyor');
    expect(window.document.querySelector('[data-board-column="review"]')).not.toBeNull();
    server.service.updateProject(projectId,{autoMerge:true});broadcastEdits();
    await wait(()=>expect(window.document.querySelector('[data-board-column="review"]')).toBeNull());
    const reviewed=server.service.createTask({projectId,title:'Merge failed',status:'review'});broadcastEdits();
    await wait(()=>expect(window.document.querySelector(`[data-board-column="review"] [data-open-task="${reviewed.id}"]`)).not.toBeNull());
  });

  it('starts the AI task organizer from the backlog header and shows its report once it finishes', async () => {
    await createProject();
    const header='[data-drop-status="backlog"] .column-header',button=()=>element(`${header} [data-organize-tasks]`);
    expect(button().getAttribute('title')).toContain('AI ile sırala');expect(button().getAttribute('aria-label')).toBe(button().getAttribute('title'));expect(button().querySelector('svg')).not.toBeNull();
    for(const status of ['ready','running','review','done'])expect(window.document.querySelector(`[data-drop-status="${status}"] [data-organize-tasks]`)).toBeNull();
    const organize=vi.spyOn(server.service,'organize');
    button().click();
    await wait(()=>expect(element('#toast').textContent).toBe('Sıralanacak bekleyen iş yok.'));expect(organize).not.toHaveBeenCalled();
    const projectId=server.service.snapshot().projects[0]!.id;server.service.createTask({projectId,title:'Backlog work'});
    await wait(()=>expect(window.document.querySelector('[data-drop-status="backlog"] [data-open-task]')).not.toBeNull());
    organize.mockImplementation(()=>({requestId:'organize_ui',status:'running',provider:'codex',startedAt:new Date().toISOString()}));
    button().click();
    await wait(()=>expect(button().dataset.organizeTasks).toBe('cancel'));
    expect(organize).toHaveBeenCalledWith(projectId,{});expect(button().getAttribute('title')).toContain('Durdurmak için tıkla');
    expect(server.service.snapshot().tasks).toHaveLength(1);
    const locked=element('[data-drop-status="backlog"] [data-open-task]');
    expect(locked.classList.contains('organize-locked')).toBe(true);expect(locked.getAttribute('aria-disabled')).toBe('true');expect(locked.hasAttribute('draggable')).toBe(false);
    expect(element('[data-drop-status="backlog"]').classList.contains('organizing')).toBe(true);expect(element('[data-drop-status="backlog"] .organize-banner').textContent).toContain('AI işleri sıralıyor');
    await wait(()=>expect(element('#ai-sheet').hidden).toBe(false));expect(element('#ai-progress-label').textContent).toBe('Taskları işliyorum…');
    await wait(()=>expect(element('#ai-sheet [data-ai-draft]').classList.contains('created')).toBe(true));
    click('#ai-close');
    locked.click();
    await wait(()=>expect(element('#toast').textContent).toBe('AI sıralaması sürerken bu iş açılamaz.'));expect(element('#task-panel').hidden).toBe(true);
    window.eval(`applyState({organizations:{${JSON.stringify(projectId)}:{requestId:'organize_ui',status:'completed',provider:'codex',startedAt:'',finishedAt:'',report:'Sıra: task_backlog_work'}}})`);
    await wait(()=>expect(element('#modal h2').textContent).toBe('AI iş sıralaması'));
    expect(element('#modal .organize-report').textContent).toContain('task_backlog_work');expect(button().dataset.organizeTasks).toBe('start');
    expect(element('#modal .organize-hero').textContent).toContain('Sıralama tamamlandı');
    expect([...window.document.querySelectorAll('#modal .organize-stat strong')].map(item=>item.textContent)).toEqual(['1','0','1']);
    expect(element('[data-drop-status="backlog"] [data-open-task]').classList.contains('organize-locked')).toBe(false);
    click('#close-modal');window.eval(`applyState({organizations:{${JSON.stringify(projectId)}:{requestId:'organize_ui',status:'completed',provider:'codex',startedAt:'',report:'again'}}})`);
    expect(element('#modal').hasAttribute('open')).toBe(false);
  });

  it('saves project worktree settings from scanned branches and the task Auto merge checkbox beside AI prepare', async () => {
    const git = (...args: string[]) => execFileSync('git', args, { cwd: directory, windowsHide: true, stdio: 'pipe' });
    git('init', '-b', 'main');git('-c','user.name=Test','-c','user.email=test@localhost','commit','--allow-empty','-m','Initial');git('branch','develop');
    click('#settings-button');expect(window.document.querySelector('input[name="useWorktree"]')).toBeNull();expect(window.document.querySelector('#field-mainBranch')).toBeNull();
    await createProject();
    expect(server.service.snapshot().projects[0]?.useWorktree).toBe(true);
    click('#project-tab-settings');click('#settings-tab-git');expect(element('#settings-panel-git').hidden).toBe(false);
    await wait(()=>expect(element<HTMLSelectElement>('#settings-field-mainBranch').options.length).toBe(2));
    expect([...element<HTMLSelectElement>('#settings-field-mainBranch').options].map(option=>option.value)).toEqual(['develop','main']);
    const enabled=element<HTMLInputElement>('input[name="useWorktree"]');enabled.checked=true;
    input('#settings-field-mainBranch','develop');submit('#project-settings-form');
    await wait(()=>expect(server.service.snapshot().projects[0]).toMatchObject({useWorktree:true,mainBranch:'develop'}));
    expect(element('#modal').hasAttribute('open')).toBe(false);
    click('#project-tab-board');click('#project-tab-settings');await wait(()=>expect(element<HTMLSelectElement>('#settings-field-mainBranch').value).toBe('develop'));expect(element<HTMLInputElement>('input[name="useWorktree"]').checked).toBe(true);expect(element('#settings-panel-git').hidden).toBe(false);
    git('branch','release');click('#settings-refresh-project-branches');await wait(()=>expect(element<HTMLSelectElement>('#settings-field-mainBranch').options.length).toBe(3));click('#project-tab-board');
    click('#create-task');input('#field-title','Auto merge from header');
    const checkbox=element<HTMLInputElement>('.modal-header input[name="autoMerge"]');
    expect(checkbox.closest('.modal-header')?.querySelector('#task-open-ai')).not.toBeNull();
    checkbox.checked=true;checkbox.dispatchEvent(new window.Event('change',{bubbles:true}));
    expect(element<HTMLInputElement>('input[name="autoMergeInherit"]').checked).toBe(false);
    submit('#modal form');await wait(()=>expect(server.service.snapshot().tasks[0]?.autoMerge).toBe(true));
    await wait(()=>expect(element('#modal').hasAttribute('open')).toBe(false));
    click('[data-open-task]');click('[data-detail-tab="info"]');
    expect(element<HTMLInputElement>('#info-autoMerge').checked).toBe(true);
    element<HTMLInputElement>('#info-autoMerge').checked=false;commit('#info-autoMerge');await wait(()=>expect(server.service.snapshot().tasks[0]?.autoMerge).toBe(false));
    await wait(()=>expect(element<HTMLSelectElement>('#info-baseBranch').value).toBe(server.service.snapshot().tasks[0]!.baseBranch));
  });

  it('offers a working restart action after a failed task and keeps the previous run', async () => {
    await createProject(); await createTask('Recover terminal failure');
    const task = server.service.snapshot().tasks[0]!;
    server.service.updateTask(task.id, { provider: 'command', command: { executable: process.execPath, args: ['-e', 'process.exit(7)'] } });
    const original = server.service.startTask(task.id);
    await wait(() => expect(server.service.run(original.id).status).toBe('failed'));
    await wait(() => expect(element('[data-run-action="restart"]').textContent).toContain('Yeniden başlat'));
    click('[data-run-action="restart"]');
    await wait(() => expect(server.service.snapshot().runs).toHaveLength(2));
    expect(server.service.task(task.id).currentRunId).not.toBe(original.id);
    expect(server.service.run(original.id).exitCode).toBe(7);
  });

  it('lists every agent of a task, keeps the latest in the console and opens earlier ones read only beside it', async () => {
    await createProject(); await createTask('Multi agent work');
    const task=server.service.snapshot().tasks[0]!,started=Date.now();
    const at=(offset:number)=>new Date(started+offset).toISOString();
    const base={taskId:task.id,executionMode:'native',pendingCommands:[],continuation:0,terminalMode:'stream'} as const;
    server.service.store.state.runs.push({...base,id:'run_first_agent',provider:'claude',status:'cancelled',startedAt:at(-60_000),finishedAt:at(-30_000),exitCode:130,sessionId:'claude-session'} as never,
      {...base,id:'run_second_agent',provider:'codex',status:'running',startedAt:at(-20_000),finishedAt:null,exitCode:null,handoff:{fromRunId:'run_first_agent',fromProvider:'claude',fromAgentName:'claude',mode:'fresh',reason:'5-hour limit reached'}} as never);
    const message=(id:string,runId:string,text:string,offset:number)=>({id,taskId:task.id,runId,agentId:null,authorType:'agent',authorName:'Agent',text,createdAt:at(offset)});
    for(const entry of [message('m1','run_first_agent','FIRST_AGENT_WORK',-50_000) as never,message('m2','run_second_agent','SECOND_AGENT_WORK',-10_000) as never])server.service.store.journal.appendMessage(entry as never);
    Object.assign(server.service.store.state.tasks[0]!,{currentRunId:'run_second_agent',status:'running',provider:'codex'});
    broadcastEdits();click('#detail-tab-console');
    await wait(()=>expect(window.document.querySelectorAll('#task-panel .task-agent-row')).toHaveLength(2));
    const rows=[...window.document.querySelectorAll('#task-panel .task-agent-row')];
    expect(rows[0]!.getAttribute('aria-pressed')).toBe('false');expect(rows[1]!.getAttribute('aria-pressed')).toBe('true');
    expect(rows[1]!.textContent).toContain('Temiz agent olarak devralındı');
    await wait(()=>expect(element('#task-panel .cv-timeline').textContent).toContain('SECOND_AGENT_WORK'));
    expect(element('#task-panel .cv-timeline').textContent).not.toContain('FIRST_AGENT_WORK');
    const root=element('#task-panel [data-agent-console]');
    click('#task-panel [data-task-agent-session="run_first_agent"]');
    await wait(()=>expect(element('#agent-child-panel .cv-timeline').textContent).toContain('FIRST_AGENT_WORK'));
    expect(element('#agent-child-panel .cv-timeline').textContent).not.toContain('SECOND_AGENT_WORK');
    expect(element('#child-agent-title').textContent).toContain('1. agent');
    expect(element<HTMLFormElement>('#agent-child-panel .cv-composer').hidden).toBe(true);
    expect(element('#task-panel [data-task-agent-session="run_first_agent"]').getAttribute('aria-pressed')).toBe('true');
    expect(element('#task-panel [data-agent-console]')).toBe(root);
    click('#close-child-agent');expect(element<HTMLElement>('#agent-child-panel').hidden).toBe(true);
    await wait(()=>expect(element('#task-panel [data-task-agent-session="run_second_agent"]').getAttribute('aria-pressed')).toBe('true'));
  });

  it('asks which agent continues after a usage limit and hands the task off with the project method', async () => {
    await createProject(); await createTask('Out of tokens');
    const task=server.service.snapshot().tasks[0]!,project=server.service.snapshot().projects[0]!;
    server.service.updateProject(project.id,{agentHandoffMode:'transcript'});
    server.service.store.state.runs.push({id:'run_exhausted',taskId:task.id,provider:'claude',status:'waiting',startedAt:new Date().toISOString(),finishedAt:null,exitCode:null,executionMode:'native',pendingCommands:[],continuation:0,terminalMode:'stream'} as never);
    Object.assign(server.service.store.state.tasks[0]!,{currentRunId:'run_exhausted',status:'waiting',provider:'claude',handoffRequest:{runId:'run_exhausted',provider:'claude',agentName:'claude',reason:'Claude AI usage limit reached',detectedAt:new Date().toISOString(),resetsAt:new Date(Date.now()+300_000).toISOString(),resumeAt:new Date(Date.now()+360_000).toISOString()}});
    server.service.updateTask(task.id,{status:'waiting'});await window.eval('refresh()');click('#detail-tab-console');
    await wait(()=>expect(element('#task-panel .handoff-notice').textContent).toContain('Claude Code ajanının tokenı bitti'));
    expect(element('#task-panel .handoff-notice').textContent).toContain('Otomatik bekleme:');
    expect(element('#task-panel .handoff-notice').textContent).toContain('Claude AI usage limit reached');
    expect(element<HTMLSelectElement>('#task-panel #field-provider').value).toBe('codex');expect(element('#task-panel .handoff-notice .model-trigger')).toBeTruthy();
    expect(element<HTMLSelectElement>('#task-panel [name=mode]').value).toBe('transcript');
    const handoff=vi.spyOn(server.service,'handoffTask').mockImplementation(async id=>{delete server.service.store.state.tasks[0]!.handoffRequest;server.service.updateTask(id,{status:'waiting'});return {task:server.service.task(id),run:server.service.run('run_exhausted')};});
    click('#task-panel .handoff-notice [type=submit]');
    await wait(()=>expect(handoff).toHaveBeenCalledWith(task.id,{provider:'codex',model:null,reasoningEffort:null,mode:'transcript'}));
    await wait(()=>expect(window.document.querySelector('#task-panel .handoff-notice')).toBeNull());
    click('#close-panel');click('#project-tab-settings');click('#settings-tab-git');
    expect(element<HTMLSelectElement>('#settings-field-agentHandoffMode').value).toBe('transcript');
  });

  it('shows run model, effort, branch and worktree independently of later profile changes', async () => {
    await createProject(); await createTask('Execution details');
    const task=server.service.snapshot().tasks[0]!;
    const agent=server.service.catalog.createAgent({name:'Original agent',provider:'codex',model:'future-model'});
    const run: import('../../control-server/types.js').Run={id:'execution-details',taskId:task.id,status:'running',provider:'codex',startedAt:new Date().toISOString(),finishedAt:null,exitCode:null,executionMode:'native',pendingCommands:[],continuation:0,
      executionSnapshot:{agent:{...agent,model:'gpt-6.1-sol'},skills:[],provider:'codex',model:'gpt-6.1-sol',instructions:'',context:'',task:{title:task.title,description:''},createdAt:new Date().toISOString()},
      executionInfo:{model:'gpt-6.1-sol',modelSource:'reported',reasoningEffort:'medium',branch:'feature/<details>',worktreePath:directory,cwd:directory}};
    server.service.store.state.runs.push(run);Object.assign(server.service.store.state.tasks[0]!,{currentRunId:run.id,status:'running',agentId:agent.id});
    broadcastEdits();
    click('#detail-tab-info');
    await wait(()=>expect(element('[data-execution-model]').textContent).toContain('gpt-6.1-sol'));
    expect(element('[data-execution-model]').textContent).toContain('gpt-6.1-sol · medium');
    expect(element('[data-execution-model]').textContent).not.toContain('future-model');
    expect(element('[data-execution-branch]').textContent).toBe('feature/<details>');
    expect(element('[data-execution-branch]').querySelector('details')).toBeNull();
    expect(element('[data-execution-worktree]').textContent).toBe(directory);
    expect(element('[data-execution-cwd]').textContent).toBe(directory);
    run.executionInfo={cwd:directory};delete run.executionSnapshot;
    broadcastEdits();
    await wait(()=>expect(element('[data-execution-model]').textContent).toContain('Model bilgisi bekleniyor'));
    expect(element('[data-execution-branch]').textContent).toBe('Branch bilgisi yok');
  });

  it('uses the same fixed header, scrolling body, and footer for every application modal family', async () => {
    click('#create-project');assertModalShell();expect(element('#modal input[name="projectAutoMerge"]').closest('.modal-body')).not.toBeNull();click('#close-modal');await createProject();
    click('#project-tab-settings');click('#settings-tab-danger');click('[data-action="delete-project"]');assertModalShell();expect(window.document.activeElement?.textContent).toBe('Vazgeç');click('#close-modal');click('#project-tab-board');
    click('#create-task');assertModalShell();expect(element('#modal').getAttribute('data-size')).toBe('wide');click('#close-modal');await createTask('Modal task');click('.panel-actions [data-action="delete-task"]');assertModalShell();click('#close-modal');click('#close-panel');
    window.eval('showAccessTokenDialog()');assertModalShell();expect(window.document.activeElement?.id).toBe('field-token');click('#close-modal');
    const agent=server.service.catalog.createAgent({name:'Modal agent',provider:'codex'}),skill=server.service.catalog.createSkill({name:'Modal skill',content:'# Skill instructions',files:[]});const workflow=server.service.workflows.create({name:'Modal workflow',steps:[{id:'first',name:'Implement',agentId:agent.id,instructions:'Do the task',condition:'always'}]});
    click('#agents-nav');click('#create-task');assertModalShell();click('#close-modal');await wait(()=>expect(window.document.querySelector('[data-edit-agent="'+agent.id+'"]')).not.toBeNull());click('[data-edit-agent="'+agent.id+'"]');assertModalShell();click('[data-delete-agent]');assertModalShell();click('#close-modal');
    click('[data-agent-library="templates"]');await wait(()=>expect(window.document.querySelector('[data-preview-template]')).not.toBeNull());element('[data-preview-template]').focus();click('[data-preview-template]');assertModalShell();expect(element('.modal-footer').textContent).toContain('Kapat');click('#clone-agent-template');assertModalShell();expect(window.document.activeElement?.id).toBe('field-name');click('#close-modal');
    click('#skills-nav');click('#create-task');assertModalShell();input('#field-content','# Long editor\n'+('Useful instructions\n'.repeat(1000)));expect(element('#field-content').closest('.modal-body')).not.toBeNull();click('#close-modal');click('[data-edit-skill="'+skill.id+'"]');assertModalShell();click('[data-delete-skill]');assertModalShell();click('#close-modal');click('[data-action="import-skill-folder"]');assertModalShell();click('#close-modal');
    click('#workflows-nav');click('#create-task');assertModalShell();click('#close-modal');click('[data-edit-workflow="'+workflow.id+'"]');assertModalShell();click('[data-delete-workflow]');assertModalShell();click('#close-modal');
    const css=await uiStyleSource();expect(css).toContain('.app-modal .modal-body{flex:1;min-height:0;overflow-y:auto');expect(css).toContain('.app-modal .modal-footer{display:flex;flex:none');expect(css).toContain('.app-modal[data-size=wide]');
  });
  it('shows a multi-user service\'s sign-in choices and the account menu, and signs out with the session\'s CSRF token', async () => {
    // A single-user service keeps the access token dialog.
    expect(await window.eval('authSession()')).toMatchObject({ mode: 'local', user: null }); expect(element('#account').hidden).toBe(true);
    window.history.replaceState(null, '', '/?sign-in-error=not-allowed');
    window.eval(`showSignInChoices(${JSON.stringify({ mode: 'sign-in', methods: [{ id: 'oidc', name: 'Okta', available: true }, { id: 'github', name: 'GitHub', available: false }], bootstrap: false, breakGlass: true })})`);
    assertModalShell(); expect(element('#modal-title').textContent).toBe('Oturum aç');
    expect(element('#modal .sign-in-error').textContent).toBe('Bu hesabın bu sunucuda oturum açmasına izin verilmiyor.'); expect(window.location.search).toBe('');
    const link = element('[data-sign-in-method="oidc"]'); expect(link.getAttribute('href')).toBe('/auth/login/oidc'); expect(link.textContent).toBe('Okta ile oturum aç');
    expect(element('#sign-in-methods button[disabled]').textContent).toBe('GitHub ile oturum aç'); expect(element('.sign-in-token').hasAttribute('open')).toBe(false);
    const base = window.fetch, sent: { path: string; init?: RequestInit }[] = [];
    window.fetch = (async (path: string, init?: RequestInit) => {
      sent.push({ path: String(path), ...(init ? { init } : {}) });
      if (String(path) === '/api/auth/token') return new window.Response(JSON.stringify({ error: 'The token is not valid.' }), { status: 401 });
      if (String(path) === '/api/auth/logout') return new window.Response('{"ok":true}', { status: 200 });
      return base(path, init);
    }) as unknown as Window['fetch'];
    try {
      input('#field-token', 'wrong-token'); submit('#modal form');
      await wait(() => expect(element('#modal .form-error').textContent).toBe('The token is not valid.'));
      expect(JSON.parse(String(sent.find((request) => request.path === '/api/auth/token')!.init!.body))).toEqual({ token: 'wrong-token' });
      click('#close-modal');
      window.eval(`renderAccount(${JSON.stringify({ user: { name: 'Ada Lovelace', email: 'ada@example.com', admin: true } })})`);
      expect(element('#account').hidden).toBe(false); expect(element('#account-initials').textContent).toBe('AL'); expect(element('#account-button').getAttribute('aria-label')).toBe('Hesap: Ada Lovelace');
      click('#account-button'); expect(element('#account-menu').hidden).toBe(false); expect(window.document.activeElement?.id).toBe('open-team-admin');
      expect(element('#account-name').textContent).toBe('Ada Lovelace'); expect(element('#account-detail').textContent).toBe('ada@example.com · Yönetici');
      window.eval(`authSessionLoad=Promise.resolve({mode:'sign-in',methods:[],user:{name:'Ada Lovelace'},csrfToken:'csrf-of-the-session'})`);
      const reload = vi.fn(); Object.defineProperty(window.location, 'reload', { value: reload, configurable: true });
      click('#sign-out');
      await wait(() => expect(reload).toHaveBeenCalled());
      const logout = sent.find((request) => request.path === '/api/auth/logout')!;
      expect(logout.init?.method).toBe('POST'); expect((logout.init?.headers as Record<string, string>)['X-AIWS-CSRF']).toBe('csrf-of-the-session');
      expect(element('#account-menu').hidden).toBe(true);
    } finally { window.fetch = base; }
  });
  it('administers users, teams, group mappings and project ownership from the account menu of a multi-user service', async () => {
    await createProject();const project=server.service.snapshot().projects[0]!;
    const member={ id:'u-bob', name:'Bob Builder', email:'bob@example.com', admin:false, identities:[{ method:'oidc', groups:['engineering'] }], teams:[{ teamId:'default', role:'member', sources:[{ kind:'everyone', role:'member' }] }, { teamId:'team_eng', role:'member', sources:[{ kind:'group', role:'member', method:'oidc', group:'engineering' }] }] };
    const admin={ id:'u-ada', name:'Ada Lovelace', email:'ada@example.com', admin:true, identities:[{ method:'oidc', groups:[] }], teams:[{ teamId:'default', role:'member', sources:[{ kind:'everyone', role:'member' }] }] };
    const teams=[{ id:'default', name:'Default', everyone:'member', groups:[], isDefault:true, projectIds:[project.id], members:[{ userId:'u-ada', role:'member', sources:[{ kind:'everyone', role:'member' }] }, { userId:'u-bob', role:'member', sources:[{ kind:'everyone', role:'member' }] }] },
      { id:'team_eng', name:'Engineering', description:'Builds the product', groups:[{ method:'oidc', group:'engineering', role:'member' }], maxConcurrent:3, isDefault:false, projectIds:[], members:[{ userId:'u-bob', role:'member', sources:[{ kind:'group', role:'member', method:'oidc', group:'engineering' }] }] }];
    const session={ mode:'sign-in', methods:[{ id:'oidc', name:'Okta', available:true }, { id:'github', name:'GitHub', available:true }], user:{ id:'u-ada', name:'Ada Lovelace', email:'ada@example.com', admin:true, teams:[{ id:'default', name:'Default', role:'member' }] }, csrfToken:'csrf-of-the-session' };
    const base=window.fetch,sent:{ path:string; method:string; body:unknown }[]=[];
    window.fetch=(async (path: string, init?: RequestInit) => {
      const method=init?.method||'GET',json=(value: unknown)=>new window.Response(JSON.stringify(value),{ status:200 });
      if(String(path).startsWith('/api/teams')||String(path).startsWith('/api/users')||String(path)==='/api/auth/session'){
        if(method!=='GET')sent.push({ path:String(path), method, body:init?.body?JSON.parse(String(init.body)):undefined });
        if(method==='DELETE')bob.identities=[{ method:'oidc', groups:[] }];
        if(String(path)==='/api/auth/session')return json(session);
        if(String(path)==='/api/teams'&&method==='GET')return json(teams);
        if(String(path)==='/api/users')return json([admin,member]);
        return json({ ok:true });
      }
      return base(path, init);
    }) as unknown as Window['fetch'];
    try {
      // A member sees no administration; a system administrator or team admin does.
      window.eval(`renderAccount(${JSON.stringify({ user:{ name:'Bob Builder', admin:false, teams:[{ id:'team_eng', name:'Engineering', role:'member' }] } })})`);
      expect(element('#open-team-admin').hidden).toBe(true);
      window.eval(`renderAccount(${JSON.stringify(session)})`);
      expect(element('#open-team-admin').hidden).toBe(false);
      click('#account-button');expect(window.document.activeElement?.id).toBe('open-team-admin');
      click('#open-team-admin');
      await wait(()=>expect(element('#modal-title').textContent).toBe('Kullanıcılar ve ekipler'));
      assertModalShell();expect(element('#modal').dataset.size).toBe('wide');expect(element('#account-menu').hidden).toBe(true);
      expect([...window.document.querySelectorAll('#modal [data-settings-subtab]')].map(tab=>tab.textContent)).toEqual(['Ekipler','Kullanıcılar','Projeler']);
      expect(element('#modal [data-team-edit="team_eng"]').closest('li')!.textContent).toContain('Üye: 1 · Proje: 0 · Agent sınırı: 3');
      // People: their teams and roles, and the system administrator switch.
      click('#modal [data-settings-subtab="users"]');
      const bobRow=element('#modal [data-user-admin="u-bob"]').closest('li')!;
      expect(bobRow.textContent).toContain('bob@example.com · Okta');expect(bobRow.textContent).toContain('Engineering · Üye');
      expect(element<HTMLButtonElement>('#modal [data-user-remove="u-ada"]').disabled).toBe(true);
      commit('#modal [data-user-admin="u-bob"]',undefined);
      await wait(()=>expect(sent.find(request=>request.path==='/api/users/u-bob')).toEqual({ path:'/api/users/u-bob', method:'PATCH', body:{ admin:false } }));
      // Project ownership.
      await wait(()=>expect(window.document.querySelector(`#modal [data-project-team="${project.id}"]`)).not.toBeNull());
      commit(`#modal [data-project-team="${project.id}"]`,'team_eng');
      await wait(()=>expect(sent.some(request=>request.path===`/api/teams/team_eng/projects/${project.id}`&&request.method==='PUT')).toBe(true));
      // The team editor: group mappings and members added by hand, saved together.
      await wait(()=>expect(window.document.querySelector('#modal [data-team-edit="team_eng"]')).not.toBeNull());
      click('#modal [data-team-edit="team_eng"]');
      await wait(()=>expect(element('#modal-title').textContent).toBe('Ekip: Engineering'));
      assertModalShell();
      expect(element<HTMLInputElement>('#field-name').value).toBe('Engineering');expect(element<HTMLSelectElement>('#field-everyone').value).toBe('');
      // The team's agent limit: a system administrator sets it, up to the bound of the execution mode.
      const limit=element<HTMLInputElement>('#field-teamMaxConcurrent');expect(limit.value).toBe('3');expect(limit.disabled).toBe(false);expect(limit.getAttribute('max')).toBe('50');input('#field-teamMaxConcurrent','5');
      expect(element('#modal [data-member-row="u-bob"]').textContent).toContain('Okta grubu engineering: Üye');expect(window.document.querySelector('#modal [data-member-row="u-bob"] [data-member-role]')).toBeNull();
      click('#modal [data-team-group-add]');
      const rows=window.document.querySelectorAll('#modal [data-group-row]');expect(rows).toHaveLength(2);
      input('#modal [data-group-row]:last-child [data-group-name]','acme/devs');input('#modal [data-group-row]:last-child [data-group-method]','github');input('#modal [data-group-row]:last-child [data-group-role]','admin');
      input('#modal [data-team-member-pick]','u-ada');input('#modal [data-team-member-pick-role]','admin');click('#modal [data-team-member-add]');
      // The added row carries the chosen role. happy-dom ignores `selected` on a select's last option, so the test sets the value a browser shows.
      expect(element('#modal [data-member-row="u-ada"] option[value="admin"]').hasAttribute('selected')).toBe(true);input('#modal [data-member-row="u-ada"] [data-member-role]','admin');
      expect(element('#modal [data-team-member-pick]').textContent).not.toContain('Ada Lovelace');
      input('#field-everyone','viewer');input('#field-name','Engineering team');
      submit('#modal form');
      await wait(()=>expect(sent.find(request=>request.path==='/api/teams/team_eng'&&request.method==='PATCH')?.body).toEqual({ name:'Engineering team', description:'Builds the product', everyone:'viewer', groups:[{ method:'oidc', group:'engineering', role:'member' }, { method:'github', group:'acme/devs', role:'admin' }], members:[{ userId:'u-ada', role:'admin' }], maxConcurrent:5 }));
      await wait(()=>expect(element('#modal-title').textContent).toBe('Kullanıcılar ve ekipler'));
      // A new team.
      click('#modal [data-team-new]');await wait(()=>expect(element('#modal-title').textContent).toBe('Yeni ekip'));
      expect(window.document.querySelector('#modal [data-team-delete]')).toBeNull();
      input('#field-name','Platform');submit('#modal form');
      await wait(()=>expect(sent.find(request=>request.path==='/api/teams'&&request.method==='POST')?.body).toEqual({ name:'Platform', description:'', everyone:null, groups:[], members:[], maxConcurrent:null }));
      // A team admin sees the limit but cannot change it, and the save leaves it out.
      session.user.admin=false;session.user.teams=[{ id:'team_eng', name:'Engineering', role:'admin' }];
      await wait(()=>expect(window.document.querySelector('#modal [data-team-new]')).not.toBeNull());window.eval('showTeamAdmin()');
      await wait(()=>expect(window.document.querySelector('#modal [data-team-new]')).toBeNull());
      click('#modal [data-team-edit="team_eng"]');await wait(()=>expect(element('#modal-title').textContent).toBe('Ekip: Engineering'));
      expect(element<HTMLInputElement>('#field-teamMaxConcurrent').disabled).toBe(true);expect(element('#field-teamMaxConcurrent').closest('.form-field')!.textContent).toContain('Ekip sınırını yalnız sistem yöneticisi değiştirebilir.');
      sent.length=0;submit('#modal form');
      await wait(()=>expect(sent.find(request=>request.path==='/api/teams/team_eng')?.body).not.toHaveProperty('maxConcurrent'));
    } finally { window.fetch=base; window.eval('authSessionLoad=null'); }
  });
  it('manages a team\'s provider credentials write-only, with its key policy and usage, from the team list', async () => {
    const session={ mode:'sign-in', methods:[{ id:'oidc', name:'Okta', available:true }], user:{ id:'u-ada', name:'Ada Lovelace', admin:false, teams:[{ id:'team_eng', name:'Engineering', role:'admin' }] }, csrfToken:'csrf-of-the-session' };
    const teams=[{ id:'team_eng', name:'Engineering', groups:[], isDefault:false, projectIds:[], members:[] }];
    const view={ teamId:'team_eng', teamName:'Engineering', installationCredentials:true, providers:[
      { id:'claude', name:'Claude Code', source:'team', variables:[{ name:'ANTHROPIC_API_KEY', set:true, hint:'…a1B2', updatedAt:'2026-12-01T10:00:00.000Z', updatedBy:'u-ada' }] },
      { id:'codex', name:'Codex', source:'installation', variables:[{ name:'OPENAI_API_KEY', set:false }] }] };
    const usage={ teamId:'team_eng', teamName:'Engineering', days:30, since:'2026-11-16T00:00:00.000Z', providers:[{ provider:'claude', source:'team', runs:3, inputTokens:1000, outputTokens:200, cacheReadTokens:0, cacheWriteTokens:0, totalTokens:1200, costUsd:1.5 }], total:{ runs:3, inputTokens:1000, outputTokens:200, cacheReadTokens:0, cacheWriteTokens:0, totalTokens:1200, costUsd:1.5 } };
    const base=window.fetch,sent:{ path:string; method:string; body:unknown }[]=[];
    window.fetch=(async (path: string, init?: RequestInit) => {
      const method=init?.method||'GET',json=(value: unknown)=>new window.Response(JSON.stringify(value),{ status:200 });
      if(String(path).startsWith('/api/teams')||String(path).startsWith('/api/users')||String(path)==='/api/auth/session'){
        if(method!=='GET')sent.push({ path:String(path), method, body:init?.body?JSON.parse(String(init.body)):undefined });
        if(method==='DELETE')bob.identities=[{ method:'oidc', groups:[] }];
        if(String(path)==='/api/auth/session')return json(session);
        if(String(path)==='/api/teams')return json(teams);
        if(String(path)==='/api/users')return json([]);
        if(String(path).startsWith('/api/teams/team_eng/usage'))return json(usage);
        return json(view);
      }
      return base(path, init);
    }) as unknown as Window['fetch'];
    try {
      window.eval(`renderAccount(${JSON.stringify(session)})`);
      click('#open-team-admin');
      await wait(()=>expect(window.document.querySelector('#modal [data-team-credentials-open="team_eng"]')).not.toBeNull());
      click('#modal [data-team-credentials-open="team_eng"]');
      await wait(()=>expect(element('#modal-title').textContent).toBe('Sağlayıcı anahtarları: Engineering'));
      assertModalShell();expect(element('#modal').dataset.size).toBe('wide');
      // A set variable shows its last characters, never a value; the fields are empty password fields.
      const row=element('#modal [data-credential-row="ANTHROPIC_API_KEY"]');
      expect(row.textContent).toContain('…a1B2');expect(row.textContent).toContain('Ayarlı');
      expect(element<HTMLInputElement>('#modal [data-credential-value="ANTHROPIC_API_KEY"]').type).toBe('password');
      expect(element<HTMLInputElement>('#modal [data-credential-value="ANTHROPIC_API_KEY"]').value).toBe('');
      expect(window.document.querySelector('#modal [data-credential-remove="OPENAI_API_KEY"]')).toBeNull();
      expect(element('#modal').textContent).toContain('Kurulumun anahtarı');
      // Only a system administrator may change the use of the installation's keys.
      expect(element<HTMLInputElement>('#modal [data-credential-installation]').disabled).toBe(true);
      // Usage by provider and source.
      const usageRow=element('#modal .team-usage-table tbody tr');
      expect(usageRow.textContent).toContain('Claude Code');expect(usageRow.textContent).toContain('Ekibin anahtarı');expect(usageRow.textContent).toContain('$1.50');
      // Saving a value sends it once and clears the field.
      input('#modal [data-credential-value="OPENAI_API_KEY"]','  sk-openai-new-value  ');
      click('#modal [data-credential-save="OPENAI_API_KEY"]');
      await wait(()=>expect(sent.find(request=>request.method==='PUT')).toEqual({ path:'/api/teams/team_eng/credentials/OPENAI_API_KEY', method:'PUT', body:{ value:'sk-openai-new-value' } }));
      await wait(()=>expect(element<HTMLInputElement>('#modal [data-credential-value="OPENAI_API_KEY"]').value).toBe(''));
      expect(element('#modal').innerHTML).not.toContain('sk-openai-new-value');
      // Removing asks first.
      click('#modal [data-credential-remove="ANTHROPIC_API_KEY"]');
      await wait(()=>expect(element('#modal-title').textContent).toBe('Anahtar kaldırılsın mı?'));
      submit('#modal form');
      await wait(()=>expect(sent.some(request=>request.method==='DELETE'&&request.path==='/api/teams/team_eng/credentials/ANTHROPIC_API_KEY')).toBe(true));
      // Back to the team list.
      await wait(()=>expect(element('#modal-title').textContent).toBe('Sağlayıcı anahtarları: Engineering'));
      click('#modal [data-team-back]');
      await wait(()=>expect(element('#modal-title').textContent).toBe('Kullanıcılar ve ekipler'));
    } finally { window.fetch=base; window.eval('authSessionLoad=null'); }
  });
  it('lists, creates once and revokes API tokens from the account menu of a multi-user service', async () => {
    const session={ mode:'sign-in', methods:[{ id:'oidc', name:'Okta', available:true }], user:{ id:'u-ada', name:'Ada Lovelace', email:'ada@example.com', admin:false, method:'oidc', teams:[{ id:'team_eng', name:'Engineering', role:'admin' }] }, csrfToken:'csrf-of-the-session' };
    const listed=[{ id:'token_1', kind:'personal', name:'Laptop <CLI>', hint:'aiws_pat_…x1Yz', scopes:['read','write'], userId:'u-ada', userName:'Ada Lovelace', createdBy:'u-ada', createdAt:'2026-12-01T10:00:00.000Z', lastUsedAt:new Date().toISOString(), expired:false },
      { id:'token_2', kind:'service', name:'CI', hint:'aiws_svc_…a2Bc', scopes:['read'], teamId:'team_eng', teamName:'Engineering', role:'viewer', createdBy:'u-ada', createdAt:'2026-12-01T10:00:00.000Z', expiresAt:'2026-12-31T10:00:00.000Z', expired:true }];
    const secret='aiws_pat_'+'S'.repeat(43);
    const base=window.fetch,sent:{ path:string; method:string; body:unknown; csrf:string|null }[]=[];
    window.fetch=(async (path: string, init?: RequestInit) => {
      const method=init?.method||'GET',json=(value: unknown, status=200)=>new window.Response(JSON.stringify(value),{ status });
      if(String(path).startsWith('/api/tokens')||String(path)==='/api/teams'||String(path)==='/api/auth/session'){
        if(method!=='GET')sent.push({ path:String(path), method, body:init?.body?JSON.parse(String(init.body)):undefined, csrf:new window.Headers(init?.headers as Record<string, string>).get('X-AIWS-CSRF') });
        if(String(path)==='/api/auth/session')return json(session);
        if(String(path)==='/api/teams')return json([{ id:'team_eng', name:'Engineering' }]);
        if(String(path)==='/api/tokens'&&method==='POST')return json({ token:secret, view:{ ...listed[0], id:'token_3', name:'Desktop', hint:'aiws_pat_…SSSS' } },201);
        if(String(path)==='/api/tokens')return json(listed);
        return json({ ok:true });
      }
      return base(path, init);
    }) as unknown as Window['fetch'];
    try {
      window.eval(`renderAccount(${JSON.stringify(session)})`);
      expect(element('#open-api-tokens').hidden).toBe(false);expect(element('#sign-out').hidden).toBe(false);
      click('#open-api-tokens');
      await wait(()=>expect(element('#modal-title').textContent).toBe('API anahtarları'));
      assertModalShell();expect(element('#account-menu').hidden).toBe(true);
      // The list never holds a token: names (escaped), kinds, scopes, owner or team, expiry and last use.
      const rows=[...window.document.querySelectorAll('#modal .team-admin-row')];
      expect(rows).toHaveLength(2);expect(element('#modal').innerHTML).toContain('Laptop &lt;CLI&gt;');
      expect(rows[0]!.textContent).toContain('aiws_pat_…x1Yz');expect(rows[0]!.textContent).toContain('Değiştirme');expect(rows[0]!.textContent).toContain('Son kullanım');
      expect(rows[1]!.textContent).toContain('Servis');expect(rows[1]!.textContent).toContain('Süresi doldu');expect(rows[1]!.textContent).toContain('Engineering ekibinde İzleyici');
      // A new token: name, expiry, scopes; read is always on. A team admin may also make a service token.
      click('#modal [data-token-new]');
      await wait(()=>expect(element('#modal-title').textContent).toBe('Yeni API anahtarı'));
      assertModalShell();
      expect(element<HTMLInputElement>('#modal [name="scopes"][value="read"]').checked).toBe(true);expect(element<HTMLInputElement>('#modal [name="scopes"][value="read"]').disabled).toBe(true);
      // happy-dom does not always follow `selected`; the test sets the value a browser shows.
      expect(element('#field-token-expiry option[value="90"]').hasAttribute('selected')).toBe(true);input('#field-token-expiry','90');
      expect(element('#modal [data-token-service]').hidden).toBe(true);
      commit('#field-token-kind','service');
      expect(element('#modal [data-token-service]').hidden).toBe(false);expect(element<HTMLInputElement>('#modal [data-token-admin-scope]').disabled).toBe(true);
      commit('#field-token-kind','personal');
      input('#field-name','Desktop');element<HTMLInputElement>('#modal [name="scopes"][value="write"]').checked=true;
      submit('#modal form');
      await wait(()=>expect(element('#modal-title').textContent).toBe('API anahtarın hazır'));
      expect(sent.find(request=>request.method==='POST')).toEqual({ path:'/api/tokens', method:'POST', body:{ name:'Desktop', kind:'personal', scopes:['read','write'], expiresInDays:90 }, csrf:'csrf-of-the-session' });
      // Shown once, read-only, with a copy button.
      expect(element<HTMLInputElement>('#modal [name="token"]').value).toBe(secret);expect(element<HTMLInputElement>('#modal [name="token"]').readOnly).toBe(true);
      expect(window.document.querySelector('#modal [data-token-copy]')).not.toBeNull();
      click('#modal [data-token-list]');
      await wait(()=>expect(element('#modal-title').textContent).toBe('API anahtarları'));
      expect(element('#modal').innerHTML).not.toContain(secret);
      // Revoking asks first.
      click('#modal [data-token-revoke="token_1"]');
      await wait(()=>expect(element('#modal').textContent).toContain('Anahtar geçersiz kılınsın mı?'));
      submit('#modal form');
      await wait(()=>expect(sent.some(request=>request.path==='/api/tokens/token_1'&&request.method==='DELETE')).toBe(true));
      // A connection that itself uses an API token (the desktop app) has no session to sign out of and creates no tokens.
      session.user.method='api-token';
      window.eval(`renderAccount(${JSON.stringify(session)})`);
      expect(element('#sign-out').hidden).toBe(true);
      click('#open-api-tokens');
      await wait(()=>expect(element('#modal').textContent).toContain('Bu bağlantı bir API anahtarı kullanıyor'));
      expect(window.document.querySelector('#modal [data-token-new]')).toBeNull();
    } finally { window.fetch=base; }
  });

  it('links code host accounts: a person through the host\'s sign-in, a system administrator for someone by login', async () => {
    const session={ mode:'sign-in', methods:[{ id:'oidc', name:'Okta', available:true }, { id:'forge', name:'Forge', available:true }], user:{ id:'u-ada', name:'Ada Lovelace', email:'ada@example.com', admin:true, method:'oidc', teams:[], accounts:[] as { method:string; login?:string }[] }, csrfToken:'csrf-of-the-session' };
    const bob={ id:'u-bob', name:'Bob Builder', email:'bob@example.com', admin:false, identities:[{ method:'oidc', groups:[] }, { method:'forge', login:'bobb', groups:[], linkedBy:'u-ada' }], teams:[] };
    const base=window.fetch,codeHosts=window.eval('state.codeHosts'),sent:{ path:string; method:string; body:unknown }[]=[];
    window.eval(`state.codeHosts=[{id:'forge',name:'Forge',pluginId:'acme.forge',enabled:true,capabilities:['users','signIn']}]`);
    const assign=vi.fn();Object.defineProperty(window.location,'assign',{ value:assign, configurable:true });
    window.fetch=(async (path: string, init?: RequestInit) => {
      const method=init?.method||'GET',json=(value: unknown, status=200)=>new window.Response(JSON.stringify(value),{ status });
      if(String(path).startsWith('/api/users')||String(path).startsWith('/api/auth/')){
        if(method!=='GET')sent.push({ path:String(path), method, body:init?.body?JSON.parse(String(init.body)):undefined });
        if(method==='DELETE')bob.identities=[{ method:'oidc', groups:[] }];
        if(String(path)==='/api/auth/session')return json(session);
        if(String(path)==='/api/auth/link/forge')return json({ redirect:'https://forge.example/login?state=s' });
        if(String(path)==='/api/users')return json([{ ...bob }]);
        return json(bob);
      }
      return base(path, init);
    }) as unknown as Window['fetch'];
    try {
      // The account menu lists the code hosts the person can link; linking signs in with the host.
      window.eval(`renderAccount(${JSON.stringify(session)})`);
      expect(element('#open-linked-accounts').hidden).toBe(false);
      click('#open-linked-accounts');
      await wait(()=>expect(element('#modal-title').textContent).toBe('Bağlı hesaplar'));
      assertModalShell();
      expect(element('#modal .team-admin-row').textContent).toContain('Bağlı hesap yok');
      click('#modal [data-account-sign-in-link="forge"]');
      await wait(()=>expect(assign).toHaveBeenCalledWith('https://forge.example/login?state=s'));
      expect(sent).toEqual([{ path:'/api/auth/link/forge', method:'POST', body:undefined }]);
      // A linked account is listed with its login and can be unlinked.
      session.user.accounts=[{ method:'forge', login:'ada-l' }];
      click('#open-linked-accounts');
      await wait(()=>expect(element('#modal .team-admin-row').textContent).toContain('Bağlı hesap: Forge @ada-l'));
      expect(window.document.querySelector('#modal [data-account-unlink="forge"]')).not.toBeNull();
      // Coming back from the host, the app says what happened.
      window.history.replaceState(null,'','/?account-link-error=in-use');
      window.eval(`{const reason=takeAddressParameter('account-link-error');if(reason)error(AIWSI18n.text(accountLinkErrors[reason]))}`);
      expect(window.location.search).toBe('');
      // A system administrator links someone's account by login from the users list, and sees who linked it.
      window.eval(`showLinkedAccounts('u-bob')`);
      await wait(()=>expect(element('#modal-title').textContent).toBe('Bob Builder · bağlı hesaplar'));
      expect(element('#modal .team-admin-row').textContent).toContain('Forge @bobb · yönetici bağladı');
      click('#modal [data-account-unlink="forge"]');
      await wait(()=>expect(element('#modal').textContent).toContain('Hesap bağlantısı kaldırılsın mı?'));
      submit('#modal form');
      await wait(()=>expect(sent.some(request=>request.path==='/api/users/u-bob/accounts/forge'&&request.method==='DELETE')).toBe(true));
      await wait(()=>expect(window.document.querySelector('#modal [data-account-link-form="forge"]')).not.toBeNull());
      click('#modal [data-account-link-form="forge"]');
      await wait(()=>expect(element('#modal-title').textContent).toBe('Forge hesabı bağla'));
      input('#field-account','bobb');submit('#modal form');
      await wait(()=>expect(sent.at(-1)).toEqual({ path:'/api/users/u-bob/accounts/forge', method:'PUT', body:{ account:'bobb' } }));
      await wait(()=>expect(element('#modal [data-account-back]').textContent).toBe('Kullanıcılara dön'));
    } finally { window.fetch=base; window.eval(`state.codeHosts=${JSON.stringify(codeHosts)}`); }
  });

  it('shows system administrators the audit log with filters, more pages and exports from the account menu', async () => {
    const session={ mode:'sign-in', methods:[{ id:'oidc', name:'Okta', available:true }], user:{ id:'u-root', name:'Root Admin', admin:true, method:'oidc', teams:[] }, csrfToken:'csrf-of-the-session' };
    const record=(seq: number, category: string, source: string, message: string)=>({ id:`audit_${seq}`, seq, at:'2026-12-01T10:00:00.000Z', category, type:`${category}.x`, source, actor:{ kind:'user', name:'Ada Lovelace', userId:'u-ada' }, message });
    const base=window.fetch,requests:{ path:string; client:string|null }[]=[];
    const created=window.URL.createObjectURL,revoked=window.URL.revokeObjectURL;
    window.URL.createObjectURL=(()=>'blob:audit') as typeof URL.createObjectURL;window.URL.revokeObjectURL=(()=>undefined) as typeof URL.revokeObjectURL;
    window.fetch=(async (path: string, init?: RequestInit) => {
      const url=String(path),json=(value: unknown)=>new window.Response(JSON.stringify(value),{ status:200 });
      if(url==='/api/auth/session')return json(session);
      if(url.startsWith('/api/audit')){
        requests.push({ path:url, client:new window.Headers(init?.headers as Record<string, string>).get('X-AIWS-Client') });
        if(url.startsWith('/api/audit/export'))return new window.Response('at,category\r\n',{ status:200, headers:{ 'content-type':'text/csv', 'content-disposition':'attachment; filename="aiws-audit-2026-12-16.csv"' } });
        return json(url.includes('cursor=3')?{ items:[record(2,'auth','ui','Ada signed in.')] }:{ items:[record(3,'task','cli','Ada started task <b>Fix</b>.')], nextCursor:'3' });
      }
      return base(path, init);
    }) as unknown as Window['fetch'];
    try {
      window.eval(`renderAccount(${JSON.stringify(session)})`);
      expect(element('#open-audit-log').hidden).toBe(false);
      click('#account-button');click('#open-audit-log');
      await wait(()=>expect(element('#modal-title').textContent).toBe('Denetim kaydı'));
      assertModalShell();expect(element('#modal').dataset.size).toBe('wide');expect(element('#account-menu').hidden).toBe(true);
      await wait(()=>expect(window.document.querySelectorAll('#modal .team-admin-row')).toHaveLength(1));
      // Messages are escaped; category and source are shown as chips, with who did it.
      const row=element('#modal .team-admin-row');
      expect(row.innerHTML).toContain('&lt;b&gt;Fix&lt;/b&gt;');expect(row.textContent).toContain('Görevler');expect(row.textContent).toContain('CLI');expect(row.textContent).toContain('Ada Lovelace');
      click('#modal [data-audit-more]');
      await wait(()=>expect(window.document.querySelectorAll('#modal .team-admin-row')).toHaveLength(2));
      expect(window.document.querySelector('#modal [data-audit-more]')).toBeNull();
      commit('#audit-category','auth');
      await wait(()=>expect(requests.at(-1)?.path).toBe('/api/audit?category=auth&limit=100'));
      click('#modal [data-audit-export="csv"]');
      await wait(()=>expect(requests.at(-1)?.path).toBe('/api/audit/export?category=auth&format=csv'));
      // The app names itself, so the audit log records it as the source of its requests.
      expect(requests.every(request=>request.client==='ui')).toBe(true);
      // Everyone else does not see the entry.
      window.eval(`renderAccount(${JSON.stringify({ ...session, user:{ ...session.user, admin:false } })})`);
      expect(element('#open-audit-log').hidden).toBe(true);
    } finally { window.fetch=base; window.URL.createObjectURL=created; window.URL.revokeObjectURL=revoked; window.eval('authSessionLoad=null'); }
  });
  it('hides and disables what a signed-in person may not do in a project, and gives it back when their access allows it', async () => {
    await createProject();const project=server.service.snapshot().projects[0]!;
    const actions={ view:'viewer', run:'member', answer:'member', merge:'member', terminal:'member', manage:'admin' };
    const access=(role: string)=>window.eval(`applyState(${JSON.stringify({ access:{ roles:{ [project.id]:role }, actions } })});render();`);
    const createTitle=element('#create-task').getAttribute('title');
    access('viewer');
    expect(element('#create-project').hasAttribute('data-access-hidden')).toBe(true);
    expect(element<HTMLButtonElement>('#create-task').disabled).toBe(true);expect(element('#create-task').title).toBe('Bu projedeki rolünüz buna izin vermiyor');
    window.eval('render();');expect(element<HTMLButtonElement>('#create-task').disabled).toBe(true);
    expect(element('#project-tab-terminal').hasAttribute('data-access-hidden')).toBe(true);expect(element('#project-tab-settings').hasAttribute('data-access-hidden')).toBe(true);
    // A disabled control does nothing even when clicked.
    element('#create-task').click();expect(element('#modal').hasAttribute('open')).toBe(false);
    // A member works in the project but does not change its settings.
    access('member');
    expect(element<HTMLButtonElement>('#create-task').disabled).toBe(false);expect(element('#create-task').getAttribute('title')).toBe(createTitle);expect(element('#project-tab-terminal').hasAttribute('data-access-hidden')).toBe(false);
    expect(element('#project-tab-settings').hasAttribute('data-access-hidden')).toBe(true);expect(element('#create-project').hasAttribute('data-access-hidden')).toBe(true);
    // An administrator's API token without the terminal and admin scopes: every project, no terminals, no service administration.
    const { terminal: _terminal, ...scoped }=actions;
    window.eval(`applyState(${JSON.stringify({ access:{ all:true, actions:scoped } })});render();`);
    expect(element<HTMLButtonElement>('#create-task').disabled).toBe(false);expect(element('#project-tab-settings').hasAttribute('data-access-hidden')).toBe(false);
    expect(element('#project-tab-terminal').hasAttribute('data-access-hidden')).toBe(true);expect(element('#create-project').hasAttribute('data-access-hidden')).toBe(true);
    window.eval(`applyState(${JSON.stringify({ access:{ all:true, system:true, actions:scoped } })});render();`);
    expect(element('#create-project').hasAttribute('data-access-hidden')).toBe(false);
    // A full state without an access summary belongs to someone who may do everything.
    window.eval('applyState({schemaVersion:1});render();');
    expect(window.document.querySelectorAll('[data-access-denied]')).toHaveLength(0);expect(element('#create-project').hasAttribute('data-access-hidden')).toBe(false);
  });

  it('workers page: shows Kubernetes workers to system administrators only, with leftover Jobs, warnings and the run summary Worker line', async () => {
    await createProject();const project=server.service.snapshot().projects[0]!;
    const item=server.service.createTask({ projectId:project.id, title:'Build in the cluster', status:'ready' });
    await wait(()=>expect(window.document.querySelector(`[data-open-task="${item.id}"]`)).not.toBeNull());
    // The native mode lists no workers, so the entry stays hidden; the Kubernetes backend does.
    expect(element('#workers-nav').hidden).toBe(true);
    expect(window.eval("state.executionBackends.find(backend=>backend.id==='kubernetes').capabilities.workloads")).toBe(true);
    const at=new Date(Date.now()-90_000).toISOString(),run=`run_${randomUUID()}`;
    const containers=[{ name:'download', init:true, state:'terminated', reason:'Completed', exitCode:0, restarts:0, ready:false },{ name:'agent', init:false, state:'running', restarts:0, ready:true }];
    const report={ backend:'kubernetes', generatedAt:at, namespace:'aiws-runs', warnings:['Kubernetes refused to list events (403 Forbidden): events is forbidden'], workers:[
      { runId:run, taskId:item.id, projectId:project.id, namespace:'aiws-runs', job:'aiws-run-live', pod:'aiws-run-live-x7k2p', state:'running', phase:'Running', node:'minikube', createdAt:at, startedAt:at, restarts:0, containers, events:[], followed:true },
      { runId:'run_gone', taskId:'task_gone', projectId:project.id, namespace:'aiws-runs', job:'aiws-run-old', pod:'aiws-run-old-q9', state:'failed', phase:'Failed', reason:'DeadlineExceeded', message:'Job was active longer than specified deadline', createdAt:at, restarts:2, containers,
        events:[{ type:'Warning', reason:'DeadlineExceeded', message:'Job was active longer than specified deadline', object:'Job/aiws-run-old', count:1, lastSeen:at }], followed:false }] };
    const liveWorker=report.workers[0]!;let workersStatus=200;const requests: string[]=[];
    const base=window.fetch;
    window.fetch=(async (path: string, init?: RequestInit) => {
      const url=String(path);
      if(url==='/api/system/workers'){requests.push(url);return new window.Response(JSON.stringify(workersStatus===200?report:{ error:'The kubernetes execution mode has no workers to show.' }),{ status:workersStatus });}
      if(url===`/api/runs/${run}/worker`){requests.push(url);return new window.Response(JSON.stringify({ runId:run, backend:'kubernetes', namespace:'aiws-runs', generatedAt:at, worker:{ ...liveWorker, state:'pending', phase:'Pending', reason:'Unschedulable', events:[{ type:'Warning', reason:'FailedScheduling', message:'0/1 nodes are available: 1 Insufficient memory.', object:'Pod/aiws-run-live-x7k2p', count:3, lastSeen:at }] }, warnings:['Some details of the worker could not be read.'] }),{ status:200 });}
      return base(path,init);
    }) as unknown as Window['fetch'];
    try {
      const mode=(value: string)=>window.eval(`applyState({settings:{...state.settings,executionMode:${JSON.stringify(value)}}});render();`);
      mode('kubernetes');
      expect(element('#workers-nav').hidden).toBe(false);
      // A project member who does not administer the service never sees it.
      window.eval(`applyState(${JSON.stringify({ access:{ roles:{ [project.id]:'member' }, actions:{ view:'viewer', run:'member' } } })});render();`);
      expect(element('#workers-nav').hidden).toBe(true);
      window.eval(`applyState(${JSON.stringify({ access:{ all:true, system:true, actions:{ view:'viewer', run:'member' } } })});render();`);
      expect(element('#workers-nav').hidden).toBe(false);
      click('#workers-nav');
      expect(element('#workers-nav').classList.contains('active')).toBe(true);
      await wait(()=>expect(window.document.querySelectorAll('.worker-card')).toHaveLength(2));
      expect(element('#breadcrumb-project').textContent).toBe('Workerlar');expect(element('#task-count').textContent).toBe('Worker sayısı: 2 · artık Job: 1');
      // The report's warning, such as missing rights to read events, shows above the workers.
      expect(element('.worker-warning').textContent).toBe('Kubernetes refused to list events (403 Forbidden): events is forbidden');
      const live=element('[data-worker="aiws-run-live"]'),leftover=element('[data-worker="aiws-run-old"]');
      expect(live.querySelector(`[data-open-task="${item.id}"]`)?.textContent).toContain('Build in the cluster');expect(live.querySelector('[data-worker-leftover]')).toBeNull();
      expect(live.querySelector('.status-pill')?.textContent).toBe('Çalışıyor');expect(live.textContent).toContain('aiws-run-live-x7k2p');expect(live.textContent).toContain('minikube');expect(live.textContent).toContain('download · Completed');
      // A leftover Job carries its badge, the unknown task's id, its events and no delete action.
      expect(leftover.querySelector('[data-worker-leftover]')?.textContent).toBe('Artık Job');expect(leftover.querySelector('.status-pill')?.textContent).toBe('Başarısız');
      expect(leftover.querySelector('.worker-task')?.textContent).toBe('Görev GONE');expect(leftover.querySelector('.worker-event')?.textContent).toContain('DeadlineExceeded');
      expect(leftover.querySelector('.worker-restarts')?.textContent).toBe('2');expect(leftover.querySelectorAll('button:not(.copy-field)')).toHaveLength(0);
      // No workers: the empty state.
      report.workers=[];report.warnings=[];click('[data-workers-refresh]');
      await wait(()=>expect(element('.workers-empty').textContent).toContain('Çalışan worker yok'));
      // A project member's run summary shows the run's worker: its pod, state, phase, last event and the generic warning.
      const record={ id:run, taskId:item.id, provider:'codex', status:'running', startedAt:at, finishedAt:null, exitCode:null, executionMode:'kubernetes', pendingCommands:[], continuation:0, terminalMode:'stream' };
      server.service.store.state.runs.push(record as never);server.service.store.scheduleSave({ runs:[record as never] });await window.eval('refresh()');mode('kubernetes');
      click('#overview-nav');click(`[data-open-task="${item.id}"]`);click('[data-detail-tab="info"]');
      await wait(()=>expect(element(`[data-run-worker="${run}"]`).textContent).toContain('FailedScheduling'));
      const line=element(`[data-run-worker="${run}"]`);
      expect(line.querySelector('.status-pill')?.textContent).toBe('Node veya imaj bekliyor');expect(line.textContent).toContain('aiws-run-live-x7k2p');expect(line.textContent).toContain('Pending · Unschedulable');
      expect(line.textContent).toContain('0/1 nodes are available: 1 Insufficient memory.');expect(line.textContent).toContain('Some details of the worker could not be read.');
      // The server answers 409 when its execution mode has no workers: the entry goes away and the page falls back to the dashboard.
      click('#workers-nav');workersStatus=409;click('[data-workers-refresh]');
      await wait(()=>expect(element('#workers-nav').hidden).toBe(true));
      expect(element('#dashboard-nav').classList.contains('active')).toBe(true);expect(window.document.querySelector('.workers-page')).toBeNull();
      expect(requests.filter(url=>url==='/api/system/workers').length).toBeGreaterThanOrEqual(3);
      mode('native');
    } finally { window.fetch=base;for(const entry of server.service.store.state.runs)if(entry.id===run)Object.assign(entry,{ status:'completed', finishedAt:at, exitCode:0 });server.service.store.scheduleSave({ runs:[run] }); }
  });

  it('workers: backs off after a failed read of a run\'s worker and never asks again after a 409', async () => {
    await createProject();const project=server.service.snapshot().projects[0]!;
    const item=server.service.createTask({ projectId:project.id, title:'Wait for the cluster', status:'ready' });
    await wait(()=>expect(window.document.querySelector(`[data-open-task="${item.id}"]`)).not.toBeNull());
    const at=new Date().toISOString(),run=`run_${randomUUID()}`;let status=500;const requests: string[]=[];
    const worker={ runId:run, taskId:item.id, projectId:project.id, namespace:'aiws-runs', job:'aiws-run-wait', pod:'aiws-run-wait-p1', state:'running', phase:'Running', createdAt:at, restarts:0, containers:[], events:[], followed:true };
    const base=window.fetch;
    window.fetch=(async (path: string, init?: RequestInit) => {
      const url=String(path);
      if(url===`/api/runs/${run}/worker`){requests.push(url);return new window.Response(JSON.stringify(status===200?{ runId:run, backend:'kubernetes', namespace:'aiws-runs', generatedAt:at, worker, warnings:[] }:{ error:status===409?'No workers in this mode.':'The cluster is unreachable.' }),{ status });}
      return base(path,init);
    }) as unknown as Window['fetch'];
    // Lets the back-off of the run's entry pass without waiting for it, as if its time had come.
    const elapse=()=>window.eval(`(()=>{const entry=runWorkers.get(${JSON.stringify(run)});if(entry)Object.assign(entry,{at:0,retryAt:0});})()`);
    const entry=()=>window.eval(`runWorkers.get(${JSON.stringify(run)})`);
    const poll=()=>window.eval('pollWorkers();render();');
    try {
      const record={ id:run, taskId:item.id, provider:'codex', status:'running', startedAt:at, finishedAt:null, exitCode:null, executionMode:'kubernetes', pendingCommands:[], continuation:0, terminalMode:'stream' };
      server.service.store.state.runs.push(record as never);server.service.store.scheduleSave({ runs:[record as never] });await window.eval('refresh()');
      window.eval(`applyState({settings:{...state.settings,executionMode:'kubernetes'}});render();`);
      click(`[data-open-task="${item.id}"]`);click('[data-detail-tab="info"]');
      // A failed read shows its error and is not repeated by renders or the timer until its back-off has passed.
      await wait(()=>expect(element(`[data-run-worker="${run}"]`).textContent).toContain('The cluster is unreachable.'));
      expect(requests).toHaveLength(1);expect(entry().failures).toBe(1);expect(entry().retryAt-entry().at).toBeGreaterThanOrEqual(6000);
      window.eval(`(()=>{runWorkers.get(${JSON.stringify(run)}).at=0;})()`);poll();poll();
      expect(requests).toHaveLength(1);
      // Each failure in a row doubles the wait.
      elapse();poll();
      await wait(()=>expect(entry().failures).toBe(2));
      expect(requests).toHaveLength(2);expect(entry().retryAt-entry().at).toBeGreaterThanOrEqual(12000);
      // A successful read ends the back-off: the timer reads the worker on every tick again.
      status=200;elapse();poll();
      await wait(()=>expect(element(`[data-run-worker="${run}"]`).textContent).toContain('aiws-run-wait-p1'));
      await wait(()=>expect(entry()?.loading).toBeFalsy());expect(entry().failures).toBeUndefined();
      const read=requests.length;poll();
      await wait(()=>expect(requests.length).toBe(read+1));
      // A 409 means the run's execution mode has no workers: the line goes away and the worker is never asked for again.
      await wait(()=>expect(entry()?.loading).toBeFalsy());status=409;poll();
      await wait(()=>expect(window.document.querySelector(`[data-run-worker="${run}"]`)).toBeNull());
      const asked=requests.length;elapse();poll();poll();
      await new Promise(resolve=>setTimeout(resolve,50));
      expect(requests).toHaveLength(asked);expect(entry().refused).toBe(true);
    } finally { window.fetch=base;for(const entry of server.service.store.state.runs)if(entry.id===run)Object.assign(entry,{ status:'completed', finishedAt:at, exitCode:0 });server.service.store.scheduleSave({ runs:[run] }); }
  });

  it('asks before Escape discards typed input, keeps the dialog on a backdrop click, and undoes an archive from the toast', async () => {
    await createProject();const project=server.service.snapshot().projects[0]!;const done=server.service.createTask({projectId:project.id,title:'Finished work',status:'done'});
    await wait(()=>expect(window.document.querySelector(`[data-open-task="${done.id}"]`)).not.toBeNull());click(`[data-open-task="${done.id}"]`);
    click('[data-action="fork-task"]');const escape=()=>element('#modal textarea[name="text"]').dispatchEvent(new window.KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}) as unknown as Event);
    escape();expect(element('#modal').hasAttribute('open')).toBe(false);
    click('[data-action="fork-task"]');typeDraft('#modal textarea[name="text"]','Keep this instruction');
    element('#modal').dispatchEvent(new window.MouseEvent('click',{bubbles:true,clientX:-10,clientY:-10}) as unknown as Event);expect(element('#modal textarea[name="text"]')).toBeTruthy();
    escape();expect(element('#modal').textContent).toContain('Kaydedilmemiş değişiklikler silinsin mi?');
    click('#modal [data-action="close-modal"]');expect(element<HTMLTextAreaElement>('#modal textarea[name="text"]').value).toBe('Keep this instruction');expect(element('#modal').hasAttribute('open')).toBe(true);
    escape();submit('#modal form');await wait(()=>expect(element('#modal').hasAttribute('open')).toBe(false));expect(server.service.snapshot().tasks).toHaveLength(1);
    click(`[data-open-task="${done.id}"]`);await wait(()=>expect(window.document.querySelector('[data-archive-task]')).not.toBeNull());click('[data-archive-task]');
    await wait(()=>expect(server.service.task(done.id).archivedAt).toBeTruthy());await wait(()=>expect(element('#toast .toast-action').textContent).toBe('Geri al'));
    click('#toast .toast-action');await wait(()=>expect(server.service.task(done.id).archivedAt).toBeFalsy());
  });
  it('keeps modal validation and drafts, restores focus, traps keyboard navigation, and ignores a stale pending submit after replacement', async () => {
    element('#create-project').focus();click('#create-project');assertModalShell();input('#field-name','Keep project draft');input('#field-repositoryPath',join(directory,'missing-folder'));submit('#modal form');await wait(()=>expect(element('.form-error').textContent).toMatch(/exist|directory/i));expect(element<HTMLInputElement>('#field-name').value).toBe('Keep project draft');expect(element('.form-error').closest('.modal-footer')).not.toBeNull();expect(element('#modal .modal-frame').hasAttribute('aria-busy')).toBe(false);
    const first=element('#close-modal'),last=element('.modal-footer button[type="submit"]');last.focus();last.dispatchEvent(new window.KeyboardEvent('keydown',{key:'Tab',bubbles:true,cancelable:true}) as unknown as Event);expect(window.document.activeElement).toBe(first);first.dispatchEvent(new window.KeyboardEvent('keydown',{key:'Tab',shiftKey:true,bubbles:true,cancelable:true}) as unknown as Event);expect(window.document.activeElement).toBe(last);
    first.dispatchEvent(new window.KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}) as unknown as Event);expect(element('#modal').hasAttribute('open')).toBe(false);expect(window.document.activeElement?.id).toBe('create-project');
    click('#create-project');input('#field-name','Pending project');input('#field-repositoryPath',directory);const transport=window.fetch;let finish!:()=>void,requests=0;vi.spyOn(window,'fetch').mockImplementation((async(path: string | URL | Request,init?: RequestInit)=>{if(String(path)==='/api/projects'&&init?.method==='POST'){requests++;await new Promise<void>(resolve=>finish=resolve);}return transport(path as never,init as never);}) as never);
    submit('#modal form');await wait(()=>expect(requests).toBe(1));expect(element<HTMLButtonElement>('.modal-footer button[type="submit"]').disabled).toBe(true);expect(element('#modal .modal-frame').getAttribute('aria-busy')).toBe('true');submit('#modal form');expect(requests).toBe(1);
    click('#close-modal');click('#create-project');input('#field-name','New popup draft');finish();await wait(()=>expect(server.service.snapshot().projects.map(project=>project.name)).toContain('Pending project'));expect(element('#modal .modal-frame').hasAttribute('aria-busy')).toBe(false);await new Promise(resolve=>setTimeout(resolve,50));expect(element('#modal').hasAttribute('open')).toBe(true);expect(element<HTMLInputElement>('#field-name').value).toBe('New popup draft');
    const backdrop=new window.MouseEvent('click',{bubbles:true,clientX:-1,clientY:-1});element('#modal').dispatchEvent(backdrop as unknown as Event);expect(element('#modal').hasAttribute('open')).toBe(false);
  });

  it('does not steal a composer draft focus when the post-save state refresh returns after the modal closes', async () => {
    await createProject();const transport=window.fetch;let afterTaskSave=false,release!:()=>void,returned=false;
    vi.spyOn(window,'fetch').mockImplementation((async(path: string | URL | Request,init?:RequestInit)=>{
      const response=await transport(path as never,init as never);
      if(String(path)==='/api/tasks'&&init?.method==='POST')afterTaskSave=true;
      if(String(path).startsWith('/api/state')&&afterTaskSave&&!release){const buffered=await response.text();await new Promise<void>(resolve=>release=resolve);returned=true;return new window.Response(buffered,{status:response.status,headers:response.headers});}
      return response;
    }) as never);
    await createTask('Late refresh focus');await wait(()=>expect(release).toBeTypeOf('function'));click('#detail-tab-console');await consoleMounted();const composer=element<HTMLTextAreaElement>('#task-message-input');composer.value='Keep typing while the refresh completes';composer.focus();composer.setSelectionRange(5,11);release();await wait(()=>expect(returned).toBe(true));await new Promise(resolve=>setTimeout(resolve,50));
    expect(window.document.activeElement).toBe(composer);expect(composer.value).toBe('Keep typing while the refresh completes');expect(composer.selectionStart).toBe(5);expect(composer.selectionEnd).toBe(11);
  });


  it('uses a native folder picker without editable paths, preserves cancellation drafts, and saves only the selected directory', async () => {
    const selected=join(directory,'picked-native');await mkdir(selected);const choose=vi.fn().mockResolvedValueOnce({canceled:true}).mockResolvedValueOnce({canceled:false,path:selected});(window as unknown as {aiwsDesktop:unknown}).aiwsDesktop={chooseDirectory:choose};
    click('#create-project');assertModalShell();expect(element<HTMLInputElement>('#field-repositoryPath').type).toBe('hidden');input('#field-name','Custom project title');input('#field-description','Keep my context');click('#choose-repository-folder');await wait(()=>expect(choose).toHaveBeenCalledTimes(1));await wait(()=>expect(element<HTMLButtonElement>('#choose-repository-folder').disabled).toBe(false));expect(element<HTMLInputElement>('#field-repositoryPath').value).toBe('');expect(element<HTMLInputElement>('#field-name').value).toBe('Custom project title');expect(element<HTMLTextAreaElement>('#field-description').value).toBe('Keep my context');
    click('#choose-repository-folder');await wait(()=>expect(element('#repository-selected-path').textContent).toBe(selected));expect(element<HTMLInputElement>('#field-repositoryPath').value).toBe(selected);expect(element<HTMLInputElement>('#field-name').value).toBe('Custom project title');submit('#modal form');await wait(()=>expect(server.service.snapshot().projects[0]?.repositoryPath).toBe(selected));
    await wait(()=>expect(element('#modal').hasAttribute('open')).toBe(false));click('#project-tab-settings');choose.mockResolvedValueOnce({canceled:false,path:directory});input('#settings-field-name','');click('#settings-choose-repository-folder');await wait(()=>expect(element<HTMLInputElement>('#settings-field-name').value).toBe(directory.split(/[\\/]/).at(-1)));expect(element('#project-settings-save-state').textContent).toBe('Kaydedilmemiş değişiklikler');expect(choose).toHaveBeenLastCalledWith({defaultPath:selected,language:'tr'});
  });
  it('renders safe readable task Markdown under a fixed header and places state-aware run actions before Edit', async () => {
    await createProject();const project=server.service.snapshot().projects[0]!;const title='Very long title '+('abcdefghij'.repeat(35)),task=server.service.createTask({projectId:project.id,title:title.slice(0,240),description:'# Acceptance\n\n- **Build** successfully\n- Review [unsafe](javascript:alert(1))\n\n~~~js\nconst example = 1;\n~~~\n\n<img src=x onerror=alert(1)>',provider:'command',command:{executable:process.execPath,args:['-e','setTimeout(()=>console.log("done"),1000)']}});
    await wait(()=>expect(window.document.querySelector('.task-card')).not.toBeNull());click('.task-card');expect(element('[data-detail-tab="info"]').getAttribute('aria-selected')).toBe('true');const header=element('#task-panel>.panel-header'),body=element('.detail-workspace');expect(header.contains(element('#task-detail-title'))).toBe(true);expect(body.contains(header)).toBe(false);expect(element('.task-description h3.cv-h1').textContent).toBe('Acceptance');expect(element('.task-description strong').textContent).toBe('Build');expect(window.document.querySelectorAll('.task-description ul>li')).toHaveLength(2);expect(window.document.querySelector('.task-description img')).toBeNull();expect(window.document.querySelector('.task-description a[href^="javascript:"]')).toBeNull();expect(element('.task-description').textContent).toContain('<img src=x onerror=alert(1)>');
    const key=element('#task-detail-title').previousElementSibling as HTMLElement;expect(key.classList.contains('task-key')).toBe(true);expect(key.textContent).toBe(`AIWS-${task.id.replace(/^[a-z]+[_-]/i,'').slice(0,6).toUpperCase()}`);
    const writeText=vi.fn().mockResolvedValue(undefined);Object.defineProperty(window.navigator,'clipboard',{configurable:true,value:{writeText}});
    click('.task-key');await wait(()=>expect(writeText).toHaveBeenCalledWith(key.textContent));await wait(()=>expect(element('.task-key-copied').textContent).toBe('Kopyalandı'));
    const actions=[...element('.panel-actions').children];expect(window.document.querySelector('[data-action="edit-task"]')).toBeNull();expect(actions.indexOf(element('.header-run-action'))).toBeLessThan(actions.indexOf(element('.panel-actions .detail-more')));expect(element('.header-run-action').getAttribute('data-run-action')).toBeNull();expect(element('.header-run-action').textContent).toContain('Hazır');click('.header-run-action');await wait(()=>expect(server.service.snapshot().runs[0]?.status).toBe('running'));await wait(()=>expect(element('.header-run-action').textContent).toBe('Çalışıyor'));expect(element<HTMLButtonElement>('.header-run-action').disabled).toBe(true);await wait(()=>expect(server.service.snapshot().runs[0]?.status).toBe('completed'));await wait(()=>expect(element('.header-run-action').getAttribute('data-move-task')).toBe('done'));click('.header-run-action');await wait(()=>expect(server.service.snapshot().tasks.find(item=>item.id===task.id)?.status).toBe('done'));await wait(()=>expect(element('.panel-actions>.header-run-action').hasAttribute('data-archive-task')).toBe(true));expect(element('.header-run-action').textContent).toBe('Arşivle');expect(window.document.querySelector('.detail-header-timer')).toBeNull();click('.header-run-action');await wait(()=>expect(server.service.snapshot().tasks.find(item=>item.id===task.id)?.archivedAt).toBeTruthy());await wait(()=>expect(window.document.querySelector('.header-run-action')).toBeNull());expect(server.service.snapshot().runs).toHaveLength(1);
    const queued=server.service.createTask({projectId:project.id,title:'Queued task',status:'ready'});await wait(()=>expect(window.document.querySelector('[data-open-task="'+queued.id+'"]')).not.toBeNull());click('[data-open-task="'+queued.id+'"]');await wait(()=>expect(element('.header-run-action').textContent).toBe('Otomatik sırada'));expect(element<HTMLButtonElement>('.header-run-action').disabled).toBe(true);expect(element('.header-run-action').getAttribute('title')).toMatch(/otomatik|agent|Agent/);
    const css=await uiStyleSource();expect(css).toContain('.task-panel>.panel-header{flex:none;');expect(css).toContain('.panel-actions{display:flex;');expect(css).toContain('.task-panel>.detail-workspace{display:flex;flex-direction:column;flex:1;min-height:0;overflow:hidden}');
  });


  it('browses actual server folders when the desktop backend is remote and keeps selection inside the project form', async () => {
    vi.stubEnv('AIWS_CONTROL_BROWSE_ROOTS',directory);const chosen=join(directory,'server-workspace');await mkdir(chosen);(window as unknown as {aiwsDesktop:unknown}).aiwsDesktop={chooseDirectory:vi.fn().mockResolvedValue({canceled:false,unsupported:true,reason:'remote-backend'})};
    click('#create-project');input('#field-description','Remote project draft');click('#choose-repository-folder');await wait(()=>expect(element('#server-folder-browser').textContent).toContain('Erişilebilir kökler'));await wait(()=>expect(window.document.querySelector('[data-folder-entry]')).not.toBeNull());expect(element('#repository-picker-note').textContent).toContain('Uzak kontrol');assertModalShell();click('[data-folder-entry="0"]');await wait(()=>expect(element('.folder-browser-list').textContent).toContain('server-workspace'));
    const folder=[...window.document.querySelectorAll('[data-folder-entry]')].find(button=>button.textContent?.includes('server-workspace'))!;(folder as unknown as HTMLElement).click();await wait(()=>expect(element('.folder-navigation').textContent).toContain(chosen));click('[data-folder-select]');expect(element('#server-folder-browser').hidden).toBe(true);expect(element<HTMLInputElement>('#field-name').value).toBe('server-workspace');expect(element<HTMLInputElement>('#field-repositoryPath').value).toBe(chosen);expect(element<HTMLTextAreaElement>('#field-description').value).toBe('Remote project draft');submit('#modal form');await wait(()=>expect(server.service.snapshot().projects[0]?.repositoryPath).toBe(chosen));
  });
  it('loads only matching local provider history, pages public messages without writes, and explicitly resumes the original Codex session', async () => {
    const factory=(window as unknown as {AIWSAgentConsole:{create:Function}}).AIWSAgentConsole;const createConsole=vi.fn((host:unknown,data:unknown)=>factory.create(host,data));(window as unknown as {AIWSAgentConsole:unknown}).AIWSAgentConsole={...factory,create:createConsole};
    const codexFolder=join(directory,'codex-history','sessions'),claudeFolder=join(directory,'claude-history','projects','fixture'),otherCwd=join(directory,'other-workspace');await mkdir(codexFolder,{recursive:true});await mkdir(claudeFolder,{recursive:true});await mkdir(otherCwd);
    const timestamp='2026-10-16T11:00:00.000Z',sessionId='11111111-1111-4111-8111-111111111111',claudeId='22222222-2222-4222-8222-222222222222';
    const rows=[{type:'session_meta',timestamp,payload:{id:sessionId,cwd:directory}},{type:'event_msg',timestamp,payload:{type:'user_message',message:'Remember the previous Codex task'}},{type:'response_item',timestamp,payload:{type:'reasoning',encrypted_content:'PRIVATE_REASONING_NEVER_RENDER'}}];
    for(let index=0;index<105;index++)rows.push({type:'response_item',timestamp,payload:{type:'message',role:'assistant',content:[{type:'output_text',text:'Public remembered response '+index}]}} as never);
    const historyPath=join(codexFolder,'rollout-target.jsonl');await writeFile(historyPath,rows.map(row=>JSON.stringify(row)).join('\n')+'\n');await utimes(historyPath,new Date('2026-10-16T12:00:00Z'),new Date('2026-10-16T12:00:00Z'));
    for(let index=0;index<31;index++){const id='33333333-3333-4333-8333-'+String(index).padStart(12,'0');await writeFile(join(codexFolder,'rollout-'+index+'.jsonl'),JSON.stringify({type:'session_meta',timestamp,payload:{id,cwd:directory}})+'\n'+JSON.stringify({type:'event_msg',timestamp,payload:{type:'user_message',message:'Older Codex conversation '+index}})+'\n');await utimes(join(codexFolder,'rollout-'+index+'.jsonl'),new Date(timestamp),new Date(timestamp));}
    await writeFile(join(codexFolder,'rollout-other.jsonl'),JSON.stringify({type:'session_meta',timestamp,payload:{id:'44444444-4444-4444-8444-444444444444',cwd:otherCwd}})+'\n'+JSON.stringify({type:'event_msg',timestamp,payload:{type:'user_message',message:'Different repository private title'}})+'\n');
    await writeFile(join(claudeFolder,'claude.jsonl'),[{type:'user',sessionId:claudeId,cwd:directory,timestamp,message:{content:'Previous Claude task'}},{type:'assistant',sessionId:claudeId,cwd:directory,timestamp,message:{id:'assistant1',content:[{type:'text',text:'Claude remembered response'},{type:'thinking',thinking:'PRIVATE_THINKING_NEVER_RENDER'}]}}].map(row=>JSON.stringify(row)).join('\n')+'\n');
    await createProject();const project=server.service.snapshot().projects[0]!;click('#project-tab-sessions');await wait(()=>expect(window.document.querySelectorAll('.history-session-card')).toHaveLength(30));expect(element('#board').textContent).not.toContain('Different repository');expect(server.service.snapshot().tasks).toHaveLength(0);expect(server.service.snapshot().runs).toHaveLength(0);click('#more-project-sessions');await wait(()=>expect(window.document.querySelectorAll('.history-session-card')).toHaveLength(33));
    input('#history-provider-filter','claude');element('#history-provider-filter').dispatchEvent(new window.Event('change',{bubbles:true}) as unknown as Event);await wait(()=>expect(window.document.querySelectorAll('.history-session-card')).toHaveLength(1));click('.history-session-card');await wait(()=>expect(element('#agent-console-host').textContent).toContain('Claude remembered response'));expect(element('#modal').hasAttribute('open')).toBe(false);expect(element('#task-panel').getAttribute('aria-modal')).toBe('true');expect(element('#agent-console-host').querySelector('[data-agent-console]')).not.toBeNull();expect(element('#agent-console-host').textContent).not.toContain('PRIVATE_THINKING');expect(element('#agent-console-host .cv-node').classList.contains('cv-user')).toBe(true);expect(element<HTMLFormElement>('#agent-console-host .cv-composer').hidden).toBe(true);click('#close-panel');expect(server.service.snapshot().tasks).toHaveLength(0);
    input('#history-provider-filter','codex');element('#history-provider-filter').dispatchEvent(new window.Event('change',{bubbles:true}) as unknown as Event);await wait(()=>expect(window.document.querySelectorAll('.history-session-card')).toHaveLength(30));const target=[...window.document.querySelectorAll('.history-session-card')].find(button=>button.textContent?.includes('Remember the previous Codex task'))!;(target as unknown as HTMLElement).click();await wait(()=>expect(element('#agent-console-host').textContent).toContain('Public remembered response 0'));expect(element('#agent-console-host').textContent).toContain('Remember the previous Codex task');expect(element('#agent-console-host').textContent).not.toContain('PRIVATE_REASONING');expect(element('#history-detail-more').hidden).toBe(false);expect(window.document.querySelectorAll('#agent-console-host > .history-context-note')).toHaveLength(1);expect(window.document.querySelectorAll('#history-detail-more')).toHaveLength(1);click('#history-detail-more');await wait(()=>expect(element('#agent-console-host').textContent).toContain('Public remembered response 104'));expect(window.document.querySelectorAll('#agent-console-host > .history-context-note')).toHaveLength(1);expect(window.document.querySelector('#history-detail-more')).toBeNull();expect(server.service.snapshot().tasks).toHaveLength(0);expect(server.service.snapshot().events).toHaveLength(0);
    const bin=join(directory,'resume-bin'),proof=join(directory,'resume-proof.json');await mkdir(bin);const script='let input="";process.stdin.on("data",part=>input+=part);process.stdin.on("end",()=>{require("node:fs").writeFileSync('+JSON.stringify(proof)+',JSON.stringify({args:process.argv.slice(2),input,codexHome:process.env.CODEX_HOME}));console.log(JSON.stringify({type:"item.completed",item:{type:"agent_message",id:"continued",text:"Original session continued"}}))});';
    if(process.platform==='win32'){const shim=join(bin,'resume.cjs');await writeFile(shim,script);await writeFile(join(bin,'codex.cmd'),'@echo off\r\n"'+process.execPath+'" "'+shim+'" %*\r\n');}else await writeFile(join(bin,'codex'),'#!/usr/bin/env node\n'+script,{mode:0o755});vi.stubEnv('PATH',bin+delimiter+(process.env.PATH||''));
    resumeOnceInStream(window,'Continue only with the next verification');click('[data-console-continue]');expect(element('#modal').hasAttribute('open')).toBe(false);await wait(()=>expect(server.service.snapshot().runs[0]?.status).toBe('completed'));await wait(()=>expect(element('#task-panel').textContent).toContain('Original session continued'));expect(element('#task-panel .cv-timeline').textContent).toContain('Public remembered response 104');expect(element('#task-panel .cv-timeline').textContent).toContain('Remember the previous Codex task');expect(element('#task-panel .cv-timeline').textContent).toContain('Geçmiş oturum');expect(server.service.snapshot().events.some(event=>event.message.includes('Public remembered response'))).toBe(false);const result=JSON.parse(await readFile(proof,'utf8'));expect(result.args.slice(0,2)).toEqual(['exec','resume']);expect(result.args).toContain(sessionId);expect(result.input).toContain('Continue only with the next verification');expect(result.codexHome).toBe(join(directory,'codex-history'));expect(createConsole.mock.calls.some(call=>(call[1] as {readOnly?:boolean}).readOnly===true)).toBe(true);expect(createConsole.mock.calls.some(call=>Boolean((call[1] as {taskId?:string}).taskId))).toBe(true);expect(server.service.snapshot().tasks).toHaveLength(1);expect(server.service.snapshot().tasks[0]?.historyResume).toMatchObject({provider:'codex',sessionId});expect(window.localStorage.getItem('aiws.project-tab.'+project.id)).toBe('sessions');expect(server.service.snapshot().tasks[0]?.sessionContinuation).toBe(true);
    const publicMessages=()=>[...window.document.querySelectorAll('#task-panel .cv-assistant>.cv-markdown')].map(node=>node.textContent?.trim());expect(publicMessages().filter(text=>text==='Original session continued')).toHaveLength(1);expect(publicMessages().filter(text=>text==='Public remembered response 0')).toHaveLength(1);
    await appendFile(historyPath,JSON.stringify({type:'response_item',timestamp:new Date().toISOString(),payload:{type:'message',role:'assistant',content:[{type:'output_text',text:'Original session continued'}]}})+'\n');await closeWindow(window, pageIdle);await mountRenderer();await wait(()=>expect(window.document.querySelector('[data-project="'+project.id+'"]')).not.toBeNull());click('[data-project="'+project.id+'"]');click('#project-tab-sessions');await wait(()=>expect(window.document.querySelector('[data-history-action="task"]')).not.toBeNull());expect(element('[data-history-action="task"]').textContent).toBe('Oturumu aç');expect(window.document.querySelector('.history-badge.linked')).toBeNull();click('[data-history-action="task"]');await wait(()=>expect(element('.history-context-note').textContent).toContain('birlikte gösteriliyor'));await wait(()=>expect(window.document.querySelector('[data-history-more]')).not.toBeNull());click('[data-history-more]');await wait(()=>expect(publicMessages()).toContain('Public remembered response 104'));expect(publicMessages().filter(text=>text==='Original session continued')).toHaveLength(1);expect(publicMessages().filter(text=>text==='Public remembered response 0')).toHaveLength(1);const freshTask=server.service.snapshot().tasks[0]!;server.service.updateTask(freshTask.id,{priority:3});await new Promise(resolve=>setTimeout(resolve,300));expect(window.document.querySelector('.task-card')).toBeNull();expect(publicMessages().filter(text=>text==='Original session continued')).toHaveLength(1);

    expect(window.document.querySelector('[data-run-action="start"]')).toBeNull();const send=vi.spyOn(server.service,'sendTaskMessage');input('#task-message-input','Apply only the next instruction');submit('#task-message-form');submit('#task-message-form');await wait(()=>expect(server.service.snapshot().runs).toHaveLength(2));await wait(()=>expect(server.service.snapshot().runs[1]?.status).toBe('completed'));expect(send).toHaveBeenCalledTimes(1);expect(send.mock.calls[0]?.[1]).toMatchObject({text:'Apply only the next instruction',continueSession:true});expect(server.service.snapshot().tasks).toHaveLength(1);expect(server.service.snapshot().runs[1]?.taskId).toBe(freshTask.id);expect(server.service.snapshot().runs[1]?.sessionId).toBe(sessionId);expect(JSON.parse(await readFile(proof,'utf8')).args).toContain(sessionId);expect(JSON.parse(await readFile(proof,'utf8')).input).toContain('Apply only the next instruction');await wait(()=>expect(element<HTMLTextAreaElement>('#task-message-input').value).toBe(''));
    send.mockRejectedValueOnce(new Error('The original session cannot be verified'));input('#task-message-input','Keep this failed continuation draft');submit('#task-message-form');await wait(()=>expect(element('.cv-send-error').textContent).toContain('cannot be verified'));expect(element<HTMLTextAreaElement>('#task-message-input').value).toBe('Keep this failed continuation draft');expect(server.service.snapshot().runs).toHaveLength(2);expect(server.service.snapshot().tasks).toHaveLength(1);
  },20000);


  it('loads continued task history from the task worktree without a missing-session warning', async () => {
    await createProject();
    const workspace = join(directory, 'continued-worktree'); await mkdir(workspace);
    const family = seedCodexAgentFamily(join(directory, 'codex-history'), workspace);
    const project = server.service.snapshot().projects[0]!;
    const pointer = await server.service.history.findSession({ ...project, repositoryPath: workspace }, 'codex', family.rootId);
    const task = server.service.createTask({ projectId: project.id, title: 'Continued task', provider: 'codex' });
    const stored = server.service.task(task.id);
    stored.worktree = { path: workspace, repositoryPath: directory, branch: 'task', mainBranch: 'main' };
    stored.historyResume = { provider: 'codex', sessionId: family.rootId, sourceId: pointer!.session.id, initialMessage: 'Continue' };
    stored.createdAt = new Date(Date.now() + 10_000).toISOString();
    await window.eval('refresh()');
    // A backlog task is not live: its card arrives with the broadcast of its creation.
    await wait(()=>element(`[data-open-task="${task.id}"]`));click(`[data-open-task="${task.id}"]`);
    await wait(() => expect(element('#task-panel .cv-timeline').textContent).toContain('ROOT_PUBLIC_ONLY'));
    expect(element('#task-panel .history-context-note').textContent).not.toContain('Session not found');
  });

  it('leaves out the earlier session section of a continued task when none of its records predate the task', async () => {
    await createProject();
    const workspace = join(directory, 'continued-worktree'); await mkdir(workspace);
    const family = seedCodexAgentFamily(join(directory, 'codex-history'), workspace);
    const project = server.service.snapshot().projects[0]!;
    const pointer = await server.service.history.findSession({ ...project, repositoryPath: workspace }, 'codex', family.rootId);
    const task = server.service.createTask({ projectId: project.id, title: 'Continued task', provider: 'codex' });
    const stored = server.service.task(task.id);
    stored.worktree = { path: workspace, repositoryPath: directory, branch: 'task', mainBranch: 'main' };
    stored.historyResume = { provider: 'codex', sessionId: family.rootId, sourceId: pointer!.session.id, initialMessage: 'Continue' };
    stored.createdAt = '2000-01-01T00:00:00.000Z';
    await window.eval('refresh()');
    // A backlog task is not live: its card arrives with the broadcast of its creation.
    await wait(()=>element(`[data-open-task="${task.id}"]`));click(`[data-open-task="${task.id}"]`);
    await wait(() => expect(element('#task-panel .history-context-note').textContent).toContain('Önceki oturum ve yeni çalışma birlikte gösteriliyor.'));
    expect(element('#task-panel .cv-timeline').textContent).not.toContain('ROOT_PUBLIC_ONLY');
    expect([...window.document.querySelectorAll('#task-panel .cv-run-header')].map(header => header.textContent)).not.toContainEqual(expect.stringContaining('Geçmiş oturum'));
  });

  it.each([false,true])('loads session cards only on demand and opens an archived linked task (held task %s)', async (held) => {
    const family=seedCodexAgentFamily(join(directory,'codex-history'),directory);
    const list=vi.spyOn(server.service.history,'list'),links=vi.spyOn(server.service,'projectSessionTasks');
    await createProject();
    const projectId=server.service.snapshot().projects[0]!.id;
    expect(list).not.toHaveBeenCalled();
    const task=server.service.createTask({projectId,title:'Archived linked task',status:'done'}),at=new Date().toISOString();
    Object.assign(server.service.task(task.id),{archivedAt:at,currentRunId:'old-session',sessionContinuation:true});
    server.service.store.records.addRun({id:'old-session',taskId:task.id,provider:'codex',sessionId:family.rootId,status:'completed',terminalMode:'pty',
      startedAt:at,finishedAt:at,exitCode:0,executionMode:'native',pendingCommands:[],continuation:0} as never);
    broadcastEdits();await wait(()=>expect(window.eval(`taskById('${task.id}')?.archivedAt`)).toBe(at));
    await remountRenderer({'aiws.project':projectId});
    click('#project-tab-sessions');
    await wait(()=>expect(element('[data-history-action="task"]').getAttribute('data-task-id')).toBe(task.id));
    expect(links).not.toHaveBeenCalled();
    expect(window.eval(`taskById('${task.id}')`)).toBeUndefined();
    // Visiting an overview can leave the task loaded but not its historical PTY.
    if(held)await window.eval(`loadTasksById(['${task.id}'],{cards:false})`);
    expect(window.eval("runById('old-session')")).toBeUndefined();
    click('[data-history-action="task"]');
    await wait(()=>expect(element('#task-detail-title').textContent).toContain('Archived linked task'));
    expect(window.eval('detailTab')).toBe('terminal');
    click('#close-panel');click('#project-tab-board');
    expect(window.eval('projectSessionCache.get(projectId).items.length')).toBe(0);
  });

  it('shows history loading errors and retry/empty states while retaining the project-scoped tab preference', async () => {
    const read=vi.spyOn(server.service.history,'list').mockRejectedValueOnce(new Error('History folder temporarily unavailable'));
    await createProject();const first=server.service.snapshot().projects[0]!;click('#project-tab-sessions');await wait(()=>expect(element('.history-error').textContent).toContain('temporarily unavailable'));expect(server.service.snapshot().tasks).toHaveLength(0);read.mockRestore();click('#refresh-project-sessions');await wait(()=>expect(element('.history-empty').textContent).toContain('henüz oturum bulunamadı'));expect(window.localStorage.getItem('aiws.project-tab.'+first.id)).toBe('sessions');
    const other=join(directory,'second-project');await mkdir(other);const second=server.service.createProject({name:'Second project',repositoryPath:other});await wait(()=>expect(window.document.querySelector('[data-project="'+second.id+'"]')).not.toBeNull());click('[data-project="'+second.id+'"]');expect(element('#project-tab-board').getAttribute('aria-selected')).toBe('true');click('[data-project="'+first.id+'"]');expect(element('#project-tab-sessions').getAttribute('aria-selected')).toBe('true');element('#project-tab-sessions').focus();element('#project-tab-sessions').dispatchEvent(new window.KeyboardEvent('keydown',{key:'ArrowLeft',bubbles:true,cancelable:true}) as unknown as Event);expect(element('#project-tab-schedules').getAttribute('aria-selected')).toBe('true');expect(server.service.snapshot().runs).toHaveLength(0);
  });


  it('searches every project session on the server with debounce, filters, date groups, keyboard navigation and single-session conversion', async () => {
    const folder=join(directory,'codex-history','sessions'),claudeFolder=join(directory,'claude-history','projects','fixture');await mkdir(folder,{recursive:true});await mkdir(claudeFolder,{recursive:true});const old=new Date('2020-01-02T10:00:00Z'),recent=new Date();
    for(let index=0;index<34;index++){const id='77777777-7777-4777-8777-'+String(index).padStart(12,'0'),path=join(folder,'rollout-'+index+'.jsonl');await writeFile(path,[{type:'session_meta',timestamp:'2020-01-02T09:00:00Z',payload:{id,cwd:directory}},{type:'event_msg',timestamp:'2020-01-02T09:00:01Z',payload:{type:'user_message',message:index%10===3?'Fix the needle parser '+index:'Ordinary request '+index}},{type:'event_msg',payload:{type:'task_complete'}}].map(row=>JSON.stringify(row)).join('\n')+'\n');await utimes(path,index<3?recent:old,index<3?recent:old);}
    const claudeId='88888888-8888-4888-8888-888888888888',claudePath=join(claudeFolder,'claude.jsonl');await writeFile(claudePath,JSON.stringify({type:'user',sessionId:claudeId,cwd:directory,timestamp:'2020-01-02T09:00:00Z',message:{content:'Claude needle follow-up'}})+'\n');await utimes(claudePath,old,old);
    await createProject();click('#project-tab-sessions');await wait(()=>expect(window.document.querySelectorAll('.history-session-card')).toHaveLength(30));
    expect([...window.document.querySelectorAll('.history-group-heading span')].map(node=>node.textContent)).toEqual(['Bugün','Daha eski']);expect(element('[data-history-summary]').textContent).toContain('35 oturum bulundu');expect(element('[data-history-summary]').textContent).toContain('30 gösteriliyor');expect(element('#more-project-sessions').textContent).toContain('(5)');expect(element('.history-session-card time').getAttribute('title')).toBeTruthy();
    const list=vi.spyOn(server.service.history,'list');const search=element<HTMLInputElement>('#history-search');search.focus();
    for(const value of ['n','ne','needle']){search.value=value;search.dispatchEvent(new window.Event('input',{bubbles:true}) as unknown as Event);}
    await wait(()=>expect(window.document.querySelectorAll('.history-session-card')).toHaveLength(5));expect(list).toHaveBeenCalledTimes(1);expect(list.mock.calls[0]?.[1]).toMatchObject({q:'needle'});expect(element('[data-history-summary]').textContent).toContain('5 sonuç');expect(window.document.querySelector('#more-project-sessions')).toBeNull();expect(element('.history-session-card mark').textContent?.toLowerCase()).toBe('needle');expect(window.document.activeElement).toBe(search);
    expect(element('#history-provider-filter').textContent).toContain('Claude Code (1)');input('#history-provider-filter','claude');element('#history-provider-filter').dispatchEvent(new window.Event('change',{bubbles:true}) as unknown as Event);await wait(()=>expect(window.document.querySelectorAll('.history-session-card')).toHaveLength(1));expect(element('.history-session-card').textContent).toContain('Claude needle follow-up');
    search.value='no such conversation';search.dispatchEvent(new window.Event('input',{bubbles:true}) as unknown as Event);search.dispatchEvent(new window.KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true}) as unknown as Event);await wait(()=>expect(element('.history-empty').textContent).toContain('Eşleşen oturum bulunamadı'));
    click('.history-empty [data-history-clear]');await wait(()=>expect(window.document.querySelectorAll('.history-session-card')).toHaveLength(30));expect(search.value).toBe('');expect(element<HTMLSelectElement>('#history-provider-filter').value).toBe('');
    input('#history-sort','oldest');element('#history-sort').dispatchEvent(new window.Event('change',{bubbles:true}) as unknown as Event);await wait(()=>expect(window.document.querySelector('.history-group-heading span')?.textContent).toBe('Daha eski'));
    input('#history-sort','recent');element('#history-sort').dispatchEvent(new window.Event('change',{bubbles:true}) as unknown as Event);await wait(()=>expect(window.document.querySelector('.history-group-heading span')?.textContent).toBe('Bugün'));
    search.focus();search.dispatchEvent(new window.KeyboardEvent('keydown',{key:'ArrowDown',bubbles:true,cancelable:true}) as unknown as Event);const opens=[...window.document.querySelectorAll('[data-history-open]')];expect(window.document.activeElement).toBe(opens[0]);
    opens[0]!.dispatchEvent(new window.KeyboardEvent('keydown',{key:'ArrowDown',bubbles:true,cancelable:true}) as unknown as Event);expect(window.document.activeElement).toBe(opens[1]);opens[1]!.dispatchEvent(new window.KeyboardEvent('keydown',{key:'End',bubbles:true,cancelable:true}) as unknown as Event);expect(window.document.activeElement).toBe(opens.at(-1));opens.at(-1)!.dispatchEvent(new window.KeyboardEvent('keydown',{key:'Home',bubbles:true,cancelable:true}) as unknown as Event);expect(window.document.activeElement).toBe(opens[0]);opens[0]!.dispatchEvent(new window.KeyboardEvent('keydown',{key:'ArrowUp',bubbles:true,cancelable:true}) as unknown as Event);expect(window.document.activeElement).toBe(search);
    (opens[0] as unknown as HTMLElement).click();await wait(()=>expect(element('#task-panel').hidden).toBe(false));await wait(()=>expect(element('[data-history-session].selected')).not.toBeNull());click('#close-panel');expect(server.service.snapshot().tasks).toHaveLength(0);
    const card=element('.history-session-card'),sourceId=card.dataset.historySession!;(card.querySelector('[data-history-action="convert"]') as unknown as HTMLElement).click();await wait(()=>expect(server.service.snapshot().tasks).toHaveLength(1));expect(server.service.snapshot().tasks[0]?.externalHistory?.sourceId).toBe(sourceId);expect(server.service.snapshot().runs).toHaveLength(0);
    await wait(()=>expect(element(`[data-history-session="${sourceId}"]`).textContent).toContain('Görev olarak ekli'));const open=element(`[data-history-session="${sourceId}"] [data-history-action="task"]`);expect(open.dataset.taskId).toBe(server.service.snapshot().tasks[0]!.id);open.click();await wait(()=>expect(element('#task-detail-title').textContent).toContain(server.service.snapshot().tasks[0]!.title));
  },20000);

  async function loadFloatingConsoleStyles(): Promise<void> {
    const style=window.document.createElement('style');style.textContent=await uiStyleSource();window.document.head.append(style);
  }
  function dragFloating(target: HTMLElement, dx: number, dy: number): void {
    target.dispatchEvent(new window.PointerEvent('pointerdown',{bubbles:true,button:0,clientX:100,clientY:100,pointerId:1}) as unknown as Event);
    window.dispatchEvent(new window.PointerEvent('pointermove',{clientX:100+dx,clientY:100+dy,pointerId:1,cancelable:true}) as unknown as Event);
    window.dispatchEvent(new window.PointerEvent('pointerup',{pointerId:1}) as unknown as Event);
    target.click();
  }

  it('keeps a floating task console alive across navigation, updates, resize and minimize', async () => {
    await loadFloatingConsoleStyles();
    await createProject();await createTask('Floating console task');click('#detail-tab-console');await consoleMounted();
    const task=server.service.snapshot().tasks[0]!;
    const root=element('#task-panel [data-agent-console]');
    const draft=element<HTMLTextAreaElement>('#task-message-input');draft.value='Keep this draft';
    click('#task-panel [data-cv-action="float"]');
    const panel=element('.floating-console');expect(window.getComputedStyle(panel.querySelector('.modal-header')!).height).toBe('30px');expect(panel.classList.contains('app-modal')).toBe(true);expect(panel.hasAttribute('open')).toBe(true);expect(panel.contains(root)).toBe(true);
    click('#close-panel');click('#settings-button');
    expect(root.isConnected).toBe(true);expect(panel.contains(root)).toBe(true);
    server.service.postMessage(task.id,{text:'Floating live update',authorType:'user'});
    await wait(()=>expect(root.textContent).toContain('Floating live update'));
    const handle=element('[data-float-resize="e"]');const width=parseFloat(panel.style.width);
    handle.dispatchEvent(new window.KeyboardEvent('keydown',{key:'ArrowRight',bubbles:true}) as unknown as Event);
    expect(parseFloat(panel.style.width)).toBe(width+20);
    const beforeLeft=parseFloat(panel.style.left),beforeTop=parseFloat(panel.style.top);
    const title=element('[data-float="restore"]');
    title.dispatchEvent(new window.PointerEvent('pointerdown',{bubbles:true,button:0,clientX:20,clientY:20,pointerId:1}) as unknown as Event);
    panel.dispatchEvent(new window.PointerEvent('pointermove',{bubbles:true,clientX:50,clientY:10,pointerId:1}) as unknown as Event);
    panel.dispatchEvent(new window.PointerEvent('pointerup',{bubbles:true,pointerId:1}) as unknown as Event);
    expect(parseFloat(panel.style.left)).toBe(beforeLeft+30);expect(parseFloat(panel.style.top)).toBe(beforeTop-10);
    title.click();
    const saved={width:panel.style.width,height:panel.style.height,left:panel.style.left,top:panel.style.top};
    click('[data-float="minimize"]');expect(element('.floating-console-body').hidden).toBe(true);
    const header=element('.floating-console .modal-header');
    header.dispatchEvent(new window.PointerEvent('pointerdown',{bubbles:true,button:0,pointerId:2}) as unknown as Event);
    header.dispatchEvent(new window.PointerEvent('pointerup',{bubbles:true,pointerId:2}) as unknown as Event);header.click();
    expect(panel.style.width).toBe(saved.width);expect(panel.style.height).toBe(saved.height);
    expect(parseFloat(panel.style.left)).toBe(8);expect(parseFloat(panel.style.top)+parseFloat(panel.style.height)).toBe(window.innerHeight-8);
    const restored={left:panel.style.left,top:panel.style.top};
    click('[data-float="fullscreen"]');expect(panel.style.width).toBe(`${window.innerWidth}px`);
    click('[data-float="fullscreen"]');expect(panel.style.width).toBe(saved.width);expect(panel.style.left).toBe(restored.left);expect(panel.style.top).toBe(restored.top);
    click('[data-float="dock"]');expect(window.document.querySelector('.floating-console')).toBeNull();
    window.eval(`openTask(${JSON.stringify(task.id)})`);click('#detail-tab-console');
    expect(element('#task-panel [data-agent-console]')).toBe(root);expect(draft.value).toBe('Keep this draft');
  });

  it('resizes floating consoles from every edge and corner while keeping the opposite edges fixed and staying on screen', async () => {
    await loadFloatingConsoleStyles();Object.defineProperty(window,'innerWidth',{value:1200,configurable:true});Object.defineProperty(window,'innerHeight',{value:900,configurable:true});
    const geometry=(panel:HTMLElement)=>({x:parseFloat(panel.style.left),y:parseFloat(panel.style.top),width:parseFloat(panel.style.width),height:parseFloat(panel.style.height)});
    for(const edge of ['n','e','s','w','nw','ne','sw','se']){
      const host=window.document.createElement('div');window.document.body.append(host);
      const popup=(window as any).AIWSUI.floatConsole(host,'Resize '+edge),panel=popup.panel as HTMLElement;
      dragFloating(panel.querySelector('.floating-console-title')!,300,-250);
      const before=geometry(panel),handle=panel.querySelector(`[data-float-resize="${edge}"]`)!;
      const dx=edge.includes('w')?-60:edge.includes('e')?60:0,dy=edge.includes('n')?-40:edge.includes('s')?40:0;
      dragFloating(handle,dx,dy);const after=geometry(panel);
      expect(after.width).toBe(before.width+(dx?60:0));expect(after.height).toBe(before.height+(dy?40:0));
      expect(after.x).toBe(before.x+(edge.includes('w')?dx:0));expect(after.y).toBe(before.y+(edge.includes('n')?dy:0));
      if(edge.includes('w'))expect(after.x+after.width).toBe(before.x+before.width);
      if(edge.includes('n'))expect(after.y+after.height).toBe(before.y+before.height);
      dragFloating(handle,dx*100,dy*100);const bounded=geometry(panel);
      expect(bounded.x).toBeGreaterThanOrEqual(8);expect(bounded.y).toBeGreaterThanOrEqual(8);
      expect(bounded.x+bounded.width).toBeLessThanOrEqual(1192);expect(bounded.y+bounded.height).toBeLessThanOrEqual(892);
      expect(panel.querySelector('.floating-console-resize')).toBeNull();popup.close();host.remove();
    }
  });

  it('stacks minimized consoles from the bottom left into rows and restores their saved size with a title click', async () => {
    await loadFloatingConsoleStyles();Object.defineProperty(window,'innerWidth',{value:620,configurable:true});Object.defineProperty(window,'innerHeight',{value:900,configurable:true});
    const popups:any[]=[];
    for(let index=0;index<8;index++){
      const host=window.document.createElement('div');window.document.body.append(host);const popup=(window as any).AIWSUI.floatConsole(host,'Dock '+index);popups.push(popup);
      popup.panel.querySelector('[data-float="minimize"]').click();
    }
    const panels=popups.map(popup=>popup.panel as HTMLElement);
    expect(panels[0]!.style.left).toBe('8px');expect(panels[0]!.style.top).toBe('862px');expect(panels[0]!.style.height).toBe('30px');
    expect(panels[1]!.style.left).toBe('276px');expect(panels[1]!.style.top).toBe('862px');
    expect(panels[2]!.style.left).toBe('8px');expect(panels[2]!.style.top).toBe('824px');
    const title=panels[0]!.querySelector('.floating-console-title')!;
    title.dispatchEvent(new window.PointerEvent('pointerdown',{bubbles:true,button:0,clientX:10,clientY:870,pointerId:3}) as unknown as Event);
    window.dispatchEvent(new window.PointerEvent('pointermove',{clientX:11,clientY:870,pointerId:3}) as unknown as Event);
    title.dispatchEvent(new window.PointerEvent('pointerup',{bubbles:true,pointerId:3}) as unknown as Event);title.click();
    expect(panels[0]!.classList.contains('is-minimized')).toBe(false);expect(panels[0]!.style.width).toBe('560px');expect(panels[0]!.style.height).toBe('360px');expect(panels[0]!.style.top).toBe('532px');
    expect(panels[1]!.style.left).toBe('8px');
    panels[0]!.querySelector<HTMLButtonElement>('[data-float="minimize"]')!.click();
    Object.defineProperty(window,'innerWidth',{value:320,configurable:true});Object.defineProperty(window,'innerHeight',{value:180,configurable:true});window.dispatchEvent(new window.Event('resize'));
    const occupied=new Set();
    for(const panel of panels){
      const x=parseFloat(panel.style.left),y=parseFloat(panel.style.top),width=parseFloat(panel.style.width),height=parseFloat(panel.style.height);
      expect(x).toBeGreaterThanOrEqual(0);expect(y).toBeGreaterThanOrEqual(0);expect(x+width).toBeLessThanOrEqual(320);expect(y+height).toBeLessThanOrEqual(180);
      expect(occupied.has(`${x},${y}`)).toBe(false);occupied.add(`${x},${y}`);
    }
    popups[0].close();expect(panels[1]!.style.left).toBe('8px');
    for(const popup of popups.slice(1))popup.close();
  });

  it('defaults to the app conversation with a separate CLI tab and preserves the console and focus on SSE', async () => {
    await closeWindow(window, pageIdle);await mountRenderer({'aiws.detail-tab':'activity','aiws.task-detail-layout':'horizontal','aiws.task-detail-tab':'obsolete'});await createProject();await createTask('Unified console task');expect(element('#detail-tab-info').getAttribute('aria-selected')).toBe('true');click('#detail-tab-console');await consoleMounted();
    expect([...window.document.querySelectorAll('#task-panel [data-detail-tab]')].map(tab=>tab.textContent)).toEqual(['Bilgiler','Sohbet','Agent Console']);expect(window.document.querySelector('#task-panel [data-detail-tab="activity"]')).toBeNull();expect(window.document.querySelector('[data-action="inline-session"]')).toBeNull();expect(element('#task-panel').getAttribute('role')).toBe('dialog');expect(element('#task-panel').getAttribute('aria-modal')).toBe('true');const root=element('#task-panel [data-agent-console]');const composer=element<HTMLTextAreaElement>('#task-panel #task-message-input');composer.value='Focused user draft';composer.focus();composer.setSelectionRange(4,10);
    const task=server.service.snapshot().tasks[0]!;server.service.postMessage(task.id,{text:'Agent update during editing',authorType:'user'});await wait(()=>expect(element('#task-panel .cv-timeline').textContent).toContain('Agent update during editing'));expect(element('#task-panel [data-agent-console]')).toBe(root);expect(window.document.activeElement).toBe(composer);expect(composer.selectionStart).toBe(4);expect(composer.selectionEnd).toBe(10);
    click('[data-detail-tab="info"]');expect(window.document.querySelector('#agent-console-host')).toBeNull();expect(element('.detail-information').textContent).toContain('Açıklama');click('[data-detail-tab="console"]');expect(element('[data-agent-console]')).toBe(root);expect(element<HTMLTextAreaElement>('#task-message-input').value).toBe('Focused user draft');
    const focusFixture=window.document.createElement('div');focusFixture.innerHTML='<button id="visible-console-tail">Visible action</button><details><summary>Collapsed tools</summary><button id="collapsed-tool-action">Hidden tool action</button></details><div hidden><button>Hidden child action</button></div><div class="cv-raw"><button>Hidden technical action</button></div>';root.append(focusFixture);const collapsedSummary=focusFixture.querySelector('summary')!;collapsedSummary.focus();collapsedSummary.dispatchEvent(new window.KeyboardEvent('keydown',{key:'Tab',bubbles:true,cancelable:true}) as unknown as Event);expect(window.document.activeElement).toBe(element('#task-panel-resizer'));expect(window.document.activeElement?.id).not.toBe('collapsed-tool-action');focusFixture.remove();
    Object.defineProperty(window,'innerWidth',{value:1600,writable:true,configurable:true});window.dispatchEvent(new window.Event('resize'));const panel=element('#task-panel'),handle=element('#task-panel-resizer'),width=()=>Number.parseInt(panel.style.getPropertyValue('--task-panel-width'));expect(width()).toBe(960);expect(handle.getAttribute('role')).toBe('separator');
    const resizeKey=(key:string)=>handle.dispatchEvent(new window.KeyboardEvent('keydown',{key,bubbles:true,cancelable:true}) as unknown as Event),pointer=(target:HTMLElement|Window['document'],type:string,clientX:number)=>target.dispatchEvent(new window.PointerEvent(type,{pointerId:7,button:0,clientX,bubbles:true,cancelable:true}) as unknown as Event);
    resizeKey('ArrowLeft');expect(width()).toBe(992);resizeKey('Home');expect(width()).toBe(560);pointer(handle,'pointerdown',1000);pointer(window.document,'pointermove',800);expect(width()).toBe(760);expect(element('[data-agent-console]')).toBe(root);server.service.postMessage(task.id,{text:'Update while resizing',authorType:'user'});await wait(()=>expect(element('.cv-timeline').textContent).toContain('Update while resizing'));expect(element('#task-panel-resizer')).toBe(handle);pointer(window.document,'pointermove',700);expect(width()).toBe(860);pointer(window.document,'pointerup',700);expect(window.localStorage.getItem('aiws.detail-width')).toBe('860');expect(window.document.documentElement.classList.contains('resizing-task-panel')).toBe(false);
    resizeKey('End');expect(width()).toBe(1584);Object.defineProperty(window,'innerWidth',{value:1000});window.dispatchEvent(new window.Event('resize'));expect(width()).toBe(984);Object.defineProperty(window,'innerWidth',{value:600});window.dispatchEvent(new window.Event('resize'));expect(width()).toBe(600);expect(handle.hidden).toBe(true);Object.defineProperty(window,'innerWidth',{value:1600});window.dispatchEvent(new window.Event('resize'));expect(width()).toBe(1584);resizeKey('Home');pointer(handle,'pointerdown',1000);pointer(window.document,'pointermove',900);click('#close-panel');expect(window.document.documentElement.classList.contains('resizing-task-panel')).toBe(false);const storedWidth=window.localStorage.getItem('aiws.detail-width')!;pointer(window.document,'pointermove',100);expect(window.localStorage.getItem('aiws.detail-width')).toBe(storedWidth);// Every open starts again from the default width.
    click('.task-card');expect(width()).toBe(960);expect(window.localStorage.getItem('aiws.detail-width')).toBeNull();
    await remountRenderer({'aiws.detail-width':storedWidth});click('.task-card');expect(element('#task-panel').style.getPropertyValue('--task-panel-width')).not.toBe('660px');expect(window.localStorage.getItem('aiws.detail-width')).toBeNull();
    const app=await uiScriptSource(isAppScript),css=await uiStyleSource();expect(app).not.toContain('inline-session');expect(css).not.toContain('inline-session');expect(app.match(/AIWSAgentConsole\.create\(/g)).toHaveLength(1);expect(window.document.querySelector('.task-card .provider-icon.codex img')?.getAttribute('src')).toBe('/icons/codex.svg');
  });


  it('leaves the task interface to the profile or the PTY default and keeps the agent profile terminal choice', async () => {
    await createProject();click('#create-task');expect(window.document.querySelector('#field-terminalMode')).toBeNull();input('#field-title','Native preference');submit('#modal form');await wait(()=>expect(server.service.snapshot().tasks).toHaveLength(1));const first=server.service.snapshot().tasks[0]!;expect(first.terminalMode).toBeUndefined();expect(server.service.snapshot().runs).toHaveLength(0);
    await wait(()=>expect(element('#modal').hasAttribute('open')).toBe(false));const legacy=server.service.catalog.createAgent({name:'Explicit stream profile',provider:'codex',terminalMode:'stream'});await wait(()=>expect(element('#agents-count').textContent).toBe('1'));click('#create-task');input('#field-title','Keep explicit profile stream');input('#field-agentId',legacy.id);element('#field-agentId').dispatchEvent(new window.Event('change',{bubbles:true}) as unknown as Event);submit('#modal form');await wait(()=>expect(server.service.snapshot().tasks).toHaveLength(2));expect(server.service.snapshot().tasks[1]).toMatchObject({agentId:legacy.id});expect(server.service.snapshot().tasks[1]?.terminalMode).toBeUndefined();expect(server.service.snapshot().agents[0]?.terminalMode).toBe('stream');
    await wait(()=>expect(element('#modal').hasAttribute('open')).toBe(false));click('#agents-nav');click('#create-task');expect(element<HTMLSelectElement>('#field-terminalMode').value).toBe('pty');input('#field-provider','command');element('#field-provider').dispatchEvent(new window.Event('change',{bubbles:true}) as unknown as Event);expect(element<HTMLSelectElement>('#field-terminalMode').value).toBe('stream');input('#field-terminalMode','pty');element('#field-terminalMode').dispatchEvent(new window.Event('change',{bubbles:true}) as unknown as Event);input('#field-provider','codex');element('#field-provider').dispatchEvent(new window.Event('change',{bubbles:true}) as unknown as Event);expect(element<HTMLSelectElement>('#field-terminalMode').value).toBe('pty');click('#close-modal');click('[data-edit-agent="'+legacy.id+'"]');expect(element<HTMLSelectElement>('#field-terminalMode').value).toBe('stream');
  });


  it('continues a past session with one click in the native terminal without a modal', async () => {
    const {rootId}=seedCodexAgentFamily(join(directory,'codex-history'),directory);
    const bin=join(directory,'continue-bin');await mkdir(bin);
    if(process.platform==='win32')await writeFile(join(bin,'codex.cmd'),'@echo off\r\nexit /b 0\r\n');else await writeFile(join(bin,'codex'),'#!/bin/sh\nexit 0\n',{mode:0o755});vi.stubEnv('PATH',bin+delimiter+(process.env.PATH||''));
    const resume=vi.spyOn(server.service,'resumeSession');
    await createProject();const project=server.service.snapshot().projects[0]!;click('#project-tab-sessions');await wait(()=>expect(window.document.querySelectorAll('.history-session-card')).toHaveLength(1));
    click('[data-history-action="resume"]');expect(element('#modal').hasAttribute('open')).toBe(false);
    await wait(()=>expect(resume).toHaveBeenCalledTimes(1));expect(resume.mock.calls[0]?.[0]).toBe(project.id);expect(resume.mock.calls[0]?.[2]).toEqual({message:'',terminalMode:'pty'});
    await wait(()=>expect(server.service.snapshot().tasks).toHaveLength(1));const task=server.service.snapshot().tasks[0]!;expect(task.historyResume).toMatchObject({provider:'codex',sessionId:rootId});expect(task.terminalMode).toBe('pty');
    await wait(()=>expect(server.service.snapshot().runs[0]?.terminalMode).toBe('pty'));expect(server.service.snapshot().runs[0]?.sessionId).toBe(rootId);
    expect(element('#modal').hasAttribute('open')).toBe(false);expect(window.document.querySelector('#history-resume-message')).toBeNull();
  },20000);

  it('nests subagent sessions under their parent session in a collapsible tree and opens a subagent from it', async () => {
    const {childIds}=seedCodexAgentFamily(join(directory,'codex-history'),directory);
    await createProject();click('#project-tab-sessions');await wait(()=>expect(window.document.querySelectorAll('.history-session-card')).toHaveLength(1));
    const toggle=element('[data-history-subagents]');expect(toggle.textContent).toContain('5 alt agent');expect(toggle.getAttribute('aria-expanded')).toBe('false');expect(window.document.querySelector('.history-subagents')).toBeNull();
    click('[data-history-subagents]');await wait(()=>expect(window.document.querySelectorAll('.history-subagents [data-history-subagent]')).toHaveLength(5));expect(element('[data-history-subagents]').getAttribute('aria-expanded')).toBe('true');expect(element('.history-subagents [role=tree]').getAttribute('aria-label')).toBe('Alt agent oturumları');expect(server.service.snapshot().tasks).toHaveLength(0);
    click(`[data-history-subagent="codex:${childIds[0]}"]`);await wait(()=>expect(element('#agent-child-panel .cv-timeline').textContent).toContain('CHILD_PUBLIC_1'));
    click('#close-child-agent');click('#close-panel');click('[data-history-subagents]');await wait(()=>expect(window.document.querySelector('.history-subagents')).toBeNull());
  },20000);

  it('shows five actual provider subagents in history and live consoles, lazily polls child output, and never sends root input to a child', async () => {
    const family=seedCodexAgentFamily(join(directory,'codex-history'),directory),{rootId,childIds}=family;
    await appendFile(family.children[0]!.path,[{type:'response_item',timestamp:new Date().toISOString(),ordinal:13,payload:{type:'custom_tool_call',call_id:'public-web-call',name:'exec',input:'text(await tools.web__run({search_query:[{q:"PUBLIC_WEB_QUERY_EVIDENCE",domains:["example.com"]}]}));'}},{type:'response_item',timestamp:new Date().toISOString(),ordinal:14,payload:{type:'custom_tool_call_output',call_id:'public-web-call',output:[{type:'input_text',text:'Actual API public source (https://example.com/evidence)\nRetained source excerpt.'}]}}].map(row=>JSON.stringify(row)).join('\n')+'\n');
    const transcripts=vi.spyOn(server.service.agentGraph,'transcript');await createProject();click('#project-tab-sessions');await wait(()=>expect(window.document.querySelectorAll('.history-session-card')).toHaveLength(1));click('.history-session-card');await wait(()=>expect(element('.cv-agent-count').textContent).toContain('5 alt agent'));expect(window.document.querySelectorAll('.cv-agent-row')).toHaveLength(6);expect(transcripts).not.toHaveBeenCalled();expect(element('[data-agent="codex:'+childIds[4]+'"]').style.getPropertyValue('--agent-depth')).toBe('0');expect(element('#agent-console-host .cv-timeline').textContent).not.toContain('CHILD_PUBLIC_1');expect(element('#agent-console-host .cv-timeline').textContent).toContain('ROOT_PUBLIC_ONLY');
    const parentConsole=element('#task-panel [data-agent-console]');click('#task-panel [data-agent="codex:'+childIds[0]+'"]');await wait(()=>expect(element('#agent-child-panel .cv-timeline').textContent).toContain('CHILD_PUBLIC_1'));expect(transcripts).toHaveBeenCalled();expect(element('#agent-child-panel .cv-timeline').textContent).not.toContain('FORKED_PARENT_CONTEXT_MUST_NOT_APPEAR');expect(element('#agent-child-panel .cv-timeline').textContent).not.toContain('PRIVATE_REASONING');expect(element<HTMLFormElement>('#agent-child-panel .cv-composer').hidden).toBe(true);expect(element<HTMLElement>('#agent-child-panel .cv-history-footer').hidden).toBe(true);expect(element('#task-panel [data-agent-console]')).toBe(parentConsole);expect(element('#task-panel .cv-timeline').textContent).toContain('ROOT_PUBLIC_ONLY');expect(element('#task-panel .cv-timeline').textContent).not.toContain('CHILD_PUBLIC_1');expect(server.service.snapshot().tasks).toHaveLength(0);
    expect(element('#agent-child-panel .cv-tool-preview').textContent).toContain('PUBLIC_WEB_QUERY_EVIDENCE');expect(element('#agent-child-panel .cv-web-output').textContent).toContain('Retained source excerpt.');expect(element<HTMLElement>('#agent-child-panel .child-agent-notice').hidden).toBe(true);expect(element('#agent-child-panel').textContent).not.toContain('Ana oturum açık kalır.');expect(element('#agent-child-panel').textContent).not.toContain('◇');expect(element('#agent-child-panel .cv-tool-sources a').getAttribute('href')).toBe('https://example.com/evidence');
    await appendFile(family.children[0]!.path,JSON.stringify({type:'response_item',timestamp:new Date().toISOString(),ordinal:13,payload:{type:'message',role:'assistant',content:[{type:'output_text',text:'Worker 1 live progress after selection'}]}})+'\n');await wait(()=>expect(element('#agent-child-panel .cv-timeline').textContent).toContain('Worker 1 live progress after selection'));expect(element('#task-panel [data-agent="codex:'+childIds[0]+'"]').getAttribute('aria-pressed')).toBe('true');
    click('#agent-child-panel [data-agent="codex:'+childIds[4]+'"]');await wait(()=>expect(element('#agent-child-panel .cv-timeline').textContent).toContain('CHILD_PUBLIC_5'));expect(window.document.querySelectorAll('#agent-child-panel')).toHaveLength(1);expect(element('#task-panel [data-agent-console]')).toBe(parentConsole);click('#close-child-agent');expect(element<HTMLElement>('#agent-child-panel').hidden).toBe(true);expect(window.document.activeElement).toBe(element('#task-panel [data-agent="codex:'+childIds[0]+'"]'));
    const bin=join(directory,'tree-provider-bin');await mkdir(bin);const code='process.stdin.resume();process.stdin.on("end",()=>{console.log(JSON.stringify({type:"thread.started",thread_id:'+JSON.stringify(rootId)+'}));console.log(JSON.stringify({type:"item.completed",item:{type:"agent_message",id:"root_live",text:"Root live coordination"}}));setInterval(()=>{},1000)});';if(process.platform==='win32'){const shim=join(bin,'codex-tree.cjs');await writeFile(shim,code);await writeFile(join(bin,'codex.cmd'),'@echo off\r\n"'+process.execPath+'" "'+shim+'" %*\r\n');}else await writeFile(join(bin,'codex'),'#!/usr/bin/env node\n'+code,{mode:0o755});vi.stubEnv('PATH',bin+delimiter+(process.env.PATH||''));
    resumeOnceInStream(window,'Keep coordinating the workers');click('#task-panel [data-console-continue]');await wait(()=>expect(element('#task-panel .cv-timeline').textContent).toContain('Root live coordination'));await wait(()=>expect(element('#task-panel .cv-agent-count').textContent).toContain('5 alt agent'));expect(window.document.querySelectorAll('#task-panel .cv-agent-row')).toHaveLength(6);const run=server.service.snapshot().runs[0]!;expect(run.sessionId).toBe(rootId);input('#task-message-input','Keep root draft');const liveRoot=element('#task-panel [data-agent-console]');click('#task-panel [data-agent="codex:'+childIds[1]+'"]');await wait(()=>expect(element('#agent-child-panel .cv-timeline').textContent).toContain('CHILD_PUBLIC_2'));expect(element<HTMLFormElement>('#agent-child-panel .cv-composer').hidden).toBe(true);const beforeMessages=server.service.snapshot().messages.length,beforeCommands=[...server.service.snapshot().runs[0]!.pendingCommands];submit('#agent-child-panel .cv-composer');await new Promise(resolve=>setTimeout(resolve,50));expect(server.service.snapshot().messages).toHaveLength(beforeMessages);expect(server.service.snapshot().runs[0]?.pendingCommands).toEqual(beforeCommands);expect(element('#task-panel [data-agent-console]')).toBe(liveRoot);expect(element<HTMLTextAreaElement>('#task-message-input').value).toBe('Keep root draft');expect(element<HTMLFormElement>('#task-panel .cv-composer').hidden).toBe(false);click('#close-child-agent');await server.service.stop(run.id);
  },20000);

  it('shows independently running provider sessions in the shared read-only console and updates native titles without creating tasks', async () => {
    const home=join(directory,'codex-history'),family=seedCodexAgentFamily(home,directory);await mkdir(join(home,'thread-writer-locks'),{recursive:true});const lock=join(home,'thread-writer-locks',family.rootId+'.lock');await writeFile(lock,'');await writeFile(join(home,'session_index.jsonl'),JSON.stringify({id:family.rootId,thread_name:'Native CLI session name'})+'\n');nativeEvidence={processes:[{pid:50001,name:'codex.exe',command:'codex'}],owners:{[lock]:[50001]}};
    await createProject();const before=JSON.stringify(server.service.snapshot());click('#overview-nav');click('#overview-tab-sessions');await wait(()=>expect(window.document.querySelectorAll('[data-session-card^="external:"]')).toHaveLength(1));expect(element('[data-session-overview]').textContent).toContain('Native CLI session name');expect(element('[data-session-filter="external"] strong').textContent).toBe('1');expect(element('#sessions-count').textContent).toBe('1');expect(element('[data-session-total]').textContent).toBe('1 aktif oturum');expect(window.document.querySelectorAll('.session-terminal [data-terminal-pane]')).toHaveLength(0);click('[data-session-card^="external:"]');await wait(()=>expect(element('.cv-timeline').textContent).toContain('ROOT_PUBLIC_ONLY'));await wait(()=>expect(element('.cv-agent-count').textContent).toContain('5 alt agent'));const root=element('[data-agent-console]');expect(window.document.querySelectorAll('#agent-console-host > .history-context-note')).toHaveLength(1);expect(element('#task-detail-title').textContent).toBe('Native CLI session name');expect(element<HTMLElement>('.cv-composer').hidden).toBe(true);expect(element<HTMLElement>('[data-console-continue]').hidden).toBe(true);expect(window.document.querySelector('[data-run-action]')).toBeNull();expect(element('#modal').hasAttribute('open')).toBe(false);click('[data-detail-tab="info"]');expect(element('.detail-information').textContent).toContain('kendi sağlayıcı penceresinde');expect(window.document.querySelector('[data-history-continue]')).toBeNull();click('[data-detail-tab="console"]');expect(element('[data-agent-console]')).toBe(root);
    click('#task-panel [data-agent="codex:'+family.childIds[0]+'"]');await wait(()=>expect(element('#agent-child-panel .cv-timeline').textContent).toContain('CHILD_PUBLIC_1'));expect(element('#agent-child-panel .cv-timeline').textContent).not.toContain('PRIVATE_REASONING');expect(element('#task-panel [data-agent-console]')).toBe(root);click('#close-child-agent');await appendFile(family.rootPath,JSON.stringify({type:'response_item',timestamp:new Date().toISOString(),payload:{type:'message',role:'assistant',content:[{type:'output_text',text:'External root live update'}]}})+'\n');await appendFile(join(home,'session_index.jsonl'),JSON.stringify({id:family.rootId,thread_name:'Renamed in native Codex'})+'\n');server.service.liveSessions.invalidate();click('[data-refresh-live]');await wait(()=>expect(element('#task-detail-title').textContent).toBe('Renamed in native Codex'));await wait(()=>expect(element('#task-panel .cv-timeline').textContent).toContain('External root live update'));expect(element('#task-panel [data-agent-console]')).toBe(root);expect(element('#task-panel .cv-console-heading strong').textContent).toBe('Renamed in native Codex');expect(element('[data-session-overview]').textContent).toContain('Renamed in native Codex');expect(window.document.querySelectorAll('#agent-console-host > .history-context-note')).toHaveLength(1);expect(element('#agent-console-host > .history-context-note').textContent).toContain('Harici canlı oturum · Salt okunur');expect(JSON.stringify(server.service.snapshot())).toBe(before);
    nativeEvidence={processes:[],owners:{}};server.service.liveSessions.invalidate();click('[data-refresh-live]');await wait(()=>expect(window.document.querySelectorAll('[data-session-card^="external:"]')).toHaveLength(0));await wait(()=>expect(element('#task-panel').textContent).toContain('Harici oturum kapandı'));expect(element('.cv-timeline').textContent).toContain('External root live update');expect(server.service.snapshot().tasks).toHaveLength(0);
  },20000);

  it('keeps polling live sessions when a render cancels a frame whose ID equals the poll timer', async () => {
    click('#overview-nav');click('#overview-tab-sessions');await wait(()=>expect(window.eval('liveSessions.loaded')).toBe(true));
    const transport=window.fetch,reads:string[]=[];
    vi.spyOn(window,'fetch').mockImplementation((async(path:string|URL|Request,init?:RequestInit)=>{if(String(path).startsWith('/api/live-sessions'))reads.push(String(path));return transport(path as string,init);}) as unknown as Window['fetch']);
    // Browsers number frames and timers separately; a pending frame can carry the poll timer's number.
    const clear=vi.spyOn(window,'clearTimeout');
    window.eval('cancelScheduledRender();renderFrame=987654;cancelScheduledRender()');
    expect(clear).not.toHaveBeenCalledWith(987654);
    clear.mockRestore();
    await wait(()=>expect(reads).toContain('/api/live-sessions'));
  });

  it('refreshes the provider name of a running task console without scanning the machine for outside sessions', async () => {
    const home=join(directory,'codex-history'),folder=join(home,'sessions'),sessionId='88888888-8888-4888-8888-000000000001',at=new Date().toISOString();await mkdir(folder,{recursive:true});
    await writeFile(join(folder,'rollout-managed.jsonl'),[{type:'session_meta',timestamp:at,payload:{id:sessionId,cwd:directory}},{type:'event_msg',timestamp:at,payload:{type:'user_message',message:'Managed request'}}].map(row=>JSON.stringify(row)).join('\n')+'\n');
    // An outside Codex session the native evidence would find: a task console must not ask for it.
    const outside=seedCodexAgentFamily(home,directory),lock=join(home,'thread-writer-locks',outside.rootId+'.lock');await mkdir(join(home,'thread-writer-locks'),{recursive:true});await writeFile(lock,'');nativeEvidence={processes:[{pid:50002,name:'codex.exe',command:'codex'}],owners:{[lock]:[50002]}};
    await createProject();const project=server.service.snapshot().projects[0]!,task=server.service.createTask({projectId:project.id,title:'Managed console',provider:'codex'});
    server.service.store.state.runs.push({id:'run_managed_title',taskId:task.id,provider:'codex',sessionId,status:'running',startedAt:at,finishedAt:null,exitCode:null,executionMode:'native',pendingCommands:[],continuation:0,terminalMode:'stream',workspacePath:directory} as never);
    Object.assign(server.service.task(task.id),{currentRunId:'run_managed_title',status:'running'});broadcastEdits();
    const transport=window.fetch,reads:string[]=[];
    vi.spyOn(window,'fetch').mockImplementation((async(path:string|URL|Request,init?:RequestInit)=>{if(String(path).startsWith('/api/live-sessions'))reads.push(String(path));return transport(path as string,init);}) as unknown as Window['fetch']);
    await wait(()=>expect(window.document.querySelector(`[data-open-task="${task.id}"]`)).not.toBeNull());click(`[data-open-task="${task.id}"]`);click('[data-detail-tab="console"]');
    await appendFile(join(home,'session_index.jsonl'),JSON.stringify({id:sessionId,thread_name:'Renamed managed thread'})+'\n');server.service.liveSessions.invalidate();
    await wait(()=>expect(element('#task-detail-title').textContent).toBe('Renamed managed thread'));
    expect(reads.length).toBeGreaterThan(0);expect(new Set(reads)).toEqual(new Set(['/api/live-sessions?scope=managed']));
    expect((await (await fetch(new URL('/api/system/metrics',server.url))).json()).liveSessionScans.count).toBe(0);
  },20000);

  it('opens subagents in one adjacent read-only offcanvas, clamps without saving the parent width, and closes the innermost pane first', async () => {
    const family=seedCodexAgentFamily(join(directory,'codex-history'),directory);await createProject();click('#project-tab-sessions');await wait(()=>expect(window.document.querySelector('.history-session-card')).not.toBeNull());click('.history-session-card');await wait(()=>expect(element('#task-panel .cv-agent-count').textContent).toContain('5 alt agent'));
    Object.defineProperty(window,'innerWidth',{value:1600,writable:true,configurable:true});window.dispatchEvent(new window.Event('resize'));const parent=element('#task-panel'),root=element('#task-panel [data-agent-console]'),handle=element('#task-panel-resizer');handle.dispatchEvent(new window.KeyboardEvent('keydown',{key:'End',bubbles:true,cancelable:true}) as unknown as Event);expect(parent.style.getPropertyValue('--task-panel-width')).toBe('1584px');const preference=window.localStorage.getItem('aiws.detail-width');
    const opener=element('#task-panel [data-agent="codex:'+family.childIds[0]+'"]');opener.click();await wait(()=>expect(element('#agent-child-panel .cv-timeline').textContent).toContain('CHILD_PUBLIC_1'));const child=element('#agent-child-panel'),childRoot=element('#agent-child-panel [data-agent-console]');expect(child.parentElement).toBe(parent.parentElement);expect(parent.contains(child)).toBe(false);expect(child.style.getPropertyValue('--child-panel-right')).toBe('1224px');expect(child.style.getPropertyValue('--child-panel-width')).toBe('360px');expect(parent.style.getPropertyValue('--task-panel-width')).toBe('1224px');expect(window.localStorage.getItem('aiws.detail-width')).toBe(preference);expect(element('#task-panel [data-agent-console]')).toBe(root);expect(element('#task-panel .cv-timeline').textContent).not.toContain('CHILD_PUBLIC_1');
    click('#agent-child-panel [data-agent="codex:'+family.childIds[4]+'"]');await wait(()=>expect(element('#agent-child-panel .cv-timeline').textContent).toContain('CHILD_PUBLIC_5'));expect(window.document.querySelectorAll('#agent-child-panel')).toHaveLength(1);expect(element('#agent-child-panel [data-agent-console]')).not.toBe(childRoot);expect(element<HTMLFormElement>('#agent-child-panel .cv-composer').hidden).toBe(true);expect(element<HTMLElement>('#agent-child-panel .cv-history-footer').hidden).toBe(true);
    Object.defineProperty(window,'innerWidth',{value:600});window.dispatchEvent(new window.Event('resize'));expect(child.dataset.stacked).toBe('true');expect(child.style.getPropertyValue('--child-panel-width')).toBe('600px');expect(child.style.getPropertyValue('--child-panel-right')).toBe('0px');expect(element('#task-panel [data-agent-console]')).toBe(root);
    element('#close-child-agent').dispatchEvent(new window.KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}) as unknown as Event);expect(child.hidden).toBe(true);expect(parent.hidden).toBe(false);expect(window.document.activeElement).toBe(opener);Object.defineProperty(window,'innerWidth',{value:1600});window.dispatchEvent(new window.Event('resize'));expect(parent.style.getPropertyValue('--task-panel-width')).toBe('1584px');expect(window.localStorage.getItem('aiws.detail-width')).toBe(preference);
    const read=server.service.agentGraph.transcript.bind(server.service.agentGraph);let release!:()=>void;const gate=new Promise<void>(resolve=>release=resolve);vi.spyOn(server.service.agentGraph,'transcript').mockImplementationOnce(async(...args)=>{await gate;return read(...args);});opener.click();click('#close-panel');expect(parent.hidden).toBe(true);expect(child.hidden).toBe(true);release();await new Promise(resolve=>setTimeout(resolve,100));expect(child.hidden).toBe(true);expect(parent.hidden).toBe(true);expect(server.service.snapshot().tasks).toHaveLength(0);
  },20000);

  it('imports every project root once from the history toolbar and keeps source-linked task consoles honest', async () => {
    const home=join(directory,'codex-history'),folder=join(home,'sessions');await mkdir(folder,{recursive:true});const timestamp='2026-10-15T12:00:00Z';
    for(let index=0;index<32;index++){const sessionId='66666666-6666-4666-8666-'+String(index).padStart(12,'0');await writeFile(join(folder,'rollout-'+index+'.jsonl'),[{type:'session_meta',timestamp,payload:{id:sessionId,cwd:directory}},{type:'event_msg',timestamp,payload:{type:'user_message',message:'Original user request '+index}},{type:'response_item',timestamp,payload:{type:'message',role:'assistant',content:[{type:'output_text',text:'Finished source '+index}]}},{type:'event_msg',timestamp,payload:{type:'task_complete'}}].map(row=>JSON.stringify(row)).join('\n')+'\n');}
    await writeFile(join(home,'session_index.jsonl'),JSON.stringify({id:'66666666-6666-4666-8666-000000000000',thread_name:'Canonical imported console'})+'\n');await createProject();click('#project-tab-sessions');await wait(()=>expect(window.document.querySelectorAll('.history-session-card')).toHaveLength(30));expect(server.service.snapshot().tasks).toHaveLength(0);click('#import-project-history');expect(element<HTMLButtonElement>('#import-project-history').disabled).toBe(true);click('#import-project-history');await wait(()=>expect(server.service.snapshot().tasks).toHaveLength(32));await wait(()=>expect(element('.history-import-status').textContent).toContain('32 görev eklendi'));expect(server.service.snapshot().runs).toHaveLength(0);expect(server.service.snapshot().tasks.every(task=>task.status==='done')).toBe(true);const imported=server.service.snapshot().tasks.find(task=>task.title==='Canonical imported console')!;expect(imported.description).toBe('Original user request 0');expect(imported.currentRunId).toBeNull();click('#import-project-history');await wait(()=>expect(element('.history-import-status').textContent).toContain('32 mevcut oturum atlandı'));expect(server.service.snapshot().tasks).toHaveLength(32);click('#project-tab-board');await wait(()=>expect(window.document.querySelector('[data-open-task="'+imported.id+'"]')).not.toBeNull());click('[data-open-task="'+imported.id+'"]');click('[data-detail-tab="console"]');await wait(()=>expect(element('.cv-timeline').textContent).toContain('Finished source 0'));expect(element('[data-agent-console]')).not.toBeNull();expect(window.document.querySelector('[data-run-action="start"]')).toBeNull();expect(element('#task-panel').textContent).not.toContain('Yeniden çalıştır');expect(server.service.snapshot().runs).toHaveLength(0);
  },20000);

  it('opens a wide task editor with only Title, Description and the agent choice outside collapsed advanced settings and preserves legacy priority', async () => {
    await createProject();click('#create-task');
    expect(element('#task-advanced').hasAttribute('open')).toBe(false);
    expect(window.document.querySelector('#task-ai-intake')).toBeNull();expect(window.document.querySelector('#task-ai-message')).toBeNull();expect(element('#task-open-ai').hidden).toBe(false);
    expect(element('#field-title').closest('#task-advanced')).toBeNull();expect(element('#field-description').closest('#task-advanced')).toBeNull();
    expect(element('#field-agentId').closest('#task-execution')).not.toBeNull();expect(element('#field-agentId').closest('#task-advanced')).toBeNull();
    for(const selector of ['#field-priority','#blocked-by-search','#field-status','#field-usageProvider','#field-tags','#field-baseBranch'])expect(element(selector).closest('#task-advanced')).not.toBeNull();
    expect(element('.modal-header').closest('.task-editor-scroll')).toBeNull();expect(element('.modal-footer').closest('.task-editor-scroll')).toBeNull();
    expect(element('#modal').classList.contains('task-editor-modal')).toBe(true);
    expect([...element<HTMLSelectElement>('#field-priority').options].map(option=>[option.text,option.value])).toEqual([['High','3'],['Medium','2'],['Low','1']]);
    expect(element<HTMLSelectElement>('#field-priority').value).toBe('2');expect(window.document.querySelector('#field-dependsOn')).toBeNull();
    input('#field-title','Minimal task');submit('#task-editor-form');await wait(()=>expect(server.service.snapshot().tasks).toHaveLength(1));
    const task=server.service.snapshot().tasks[0]!;expect(task.priority).toBe(2);await wait(()=>expect(element('#modal').hasAttribute('open')).toBe(false));server.service.updateTask(task.id,{priority:-22,title:'Legacy task'});await wait(()=>expect(element('.task-card h3').textContent).toBe('Legacy task'));
    click(`[data-open-task="${task.id}"]`);click('[data-detail-tab="info"]');await wait(()=>expect(element<HTMLSelectElement>('#info-priority').value).toBe('-22'));expect(element('#info-priority').textContent).toContain('Custom (-22)');
    commit('#info-title','Keep legacy priority');await wait(()=>expect(server.service.task(task.id).title).toBe('Keep legacy priority'));expect(server.service.task(task.id).priority).toBe(-22);
    commit('#info-priority','3');await wait(()=>expect(server.service.task(task.id).priority).toBe(3));
    const css=await uiStyleSource();expect(css).toContain('.task-editor-scroll{');expect(css).toContain('width:min(900px');
  },15000);
  it('splits advanced options into tabs without nested groups and preserves values through draft restore and save', async () => {
    await createProject();click('#create-task');
    expect(window.document.querySelector('.task-option-group')).toBeNull();expect(window.document.querySelector('.ready-explainer')).toBeNull();
    expect([...window.document.querySelectorAll('[data-task-option-tab]')].map(tab=>tab.getAttribute('data-task-option-tab'))).toEqual(['planning','triggers','labels','git']);
    for(const [selector,id] of [['#field-priority','planning'],['#field-status','planning'],['#blocked-by-search','planning'],['#field-scheduledAt','triggers'],['#field-usageProvider','triggers'],['#field-tags','labels'],['#field-baseBranch','git']]){
      expect(element(selector!).closest('.task-option-panel')?.id).toBe(`task-options-${id}`);
    }
    for(const selector of ['#field-workflowId','input[name="deployRequested"]','input[name="skillIds"]'])expect(window.document.querySelector(selector),selector).toBeNull();
    expect(element('#field-title').closest('.form-field')?.nextElementSibling?.id).toBe('task-execution');expect(element('#field-agentId').closest('#task-execution')).not.toBeNull();
    (element('#task-advanced') as HTMLDetailsElement).open=true;
    expect(element('#task-options-planning').hidden).toBe(false);expect(element('#task-options-labels').hidden).toBe(true);
    click('#task-tab-labels');expect(element('#task-options-labels').hidden).toBe(false);expect(element('#task-options-planning').hidden).toBe(true);expect(element('#task-tab-labels').getAttribute('aria-selected')).toBe('true');
    element('#task-tab-labels').dispatchEvent(new window.KeyboardEvent('keydown',{key:'ArrowRight',bubbles:true,cancelable:true}) as unknown as Event);expect(element('#task-options-git').hidden).toBe(false);
    input('#field-title','Compact settings');input('#field-priority','3');
    input('#field-tags','frontend, polish');element('#field-tags').dispatchEvent(new window.Event('input',{bubbles:true}) as unknown as Event);
    expect(element('#task-tab-labels .task-option-count').textContent).toBe('2');expect(element('#task-tab-planning .task-option-count').textContent).toBe('');
    element('#modal').dispatchEvent(new window.MouseEvent('click',{bubbles:true,clientX:-10,clientY:-10}) as unknown as Event);
    click('#restore-task-draft');expect(element('#task-options-git').hidden).toBe(false);
    expect(element<HTMLSelectElement>('#field-priority').value).toBe('3');
    submit('#task-editor-form');await wait(()=>expect(server.service.snapshot().tasks).toHaveLength(1));
    expect(server.service.snapshot().tasks[0]).toMatchObject({title:'Compact settings',priority:3,tags:['frontend','polish'],status:'backlog'});
  });
  it('sets and edits a quota trigger from the task editor and the detail panel', async () => {
    await mkdir(join(directory,'.windows-ai-token-viewer'),{recursive:true});
    const now=Math.floor(Date.now()/1000);
    await writeFile(join(directory,'.windows-ai-token-viewer','usage-cache.json'),JSON.stringify({codex:{updated_at:new Date().toISOString(),value:{rate_limit:{primary_window:{used_percent:24,limit_window_seconds:18000,reset_at:now+3600},secondary_window:{used_percent:63,limit_window_seconds:604800,reset_at:now+86400}}}}}));
    // The server read usage before this cache existed and keeps that scan for five seconds; check codex alone as the usage dialog does.
    await window.eval("checkTokenProvider('codex')");
    const css=await uiStyleSource();expect(css).toContain('.usage-trigger-field{position:fixed;');
    await createProject();click('#create-task');input('#field-title','Spend leftover tokens');edit('#field-status','ready');
    const modalToggle=element('#modal [data-usage-toggle]'),modalPopup=element<HTMLElement>('#field-usagePopup');
    modalToggle.getBoundingClientRect=()=>({left:120,top:700,right:320,bottom:732,width:200,height:32,x:120,y:700,toJSON(){}}) as DOMRect;
    Object.defineProperty(modalPopup,'offsetHeight',{configurable:true,value:130});Object.defineProperty(modalPopup,'offsetWidth',{configurable:true,value:280});
    click('#modal [data-usage-toggle]');expect(modalPopup.hidden).toBe(false);expect(modalPopup.classList.contains('is-above')).toBe(true);
    expect(Number.parseInt(modalPopup.style.top,10)).toBe(566);expect(Number.parseInt(modalPopup.style.left,10)).toBe(120);
    expect(element<HTMLSelectElement>('#field-usageWindow').disabled).toBe(true);
    edit('#field-usageProvider','codex');
    await wait(()=>expect(element<HTMLSelectElement>('#field-usageWindow').options.length).toBeGreaterThan(1));
    expect(element<HTMLSelectElement>('#field-usageWindow').disabled).toBe(false);expect(element('#task-tab-triggers .task-option-count').textContent).toBe('1');
    edit('#field-usageWindow','weekly');input('#field-usageMinutes','90');
    submit('#task-editor-form');
    await wait(()=>expect(server.service.snapshot().tasks[0]?.usageTrigger).toEqual({provider:'codex',window:'weekly',windowMinutes:10080,withinMinutes:90}));
    const id=server.service.snapshot().tasks[0]!.id;
    await wait(()=>expect(element('#modal').hasAttribute('open')).toBe(false));
    // The dialog closes before the board receives the new task.
    await wait(()=>expect(window.document.querySelector(`[data-open-task="${id}"]`)).not.toBeNull());
    click(`[data-open-task="${id}"]`);click('[data-detail-tab="info"]');
    await wait(()=>expect(element<HTMLSelectElement>('#info-usageProvider').value).toBe('codex'));
    const infoRows=()=>[...window.document.querySelectorAll('.detail-information .issue-panel > .issue-fields > [data-info-row]')].map(node=>node.getAttribute('data-info-row'));
    expect(infoRows().slice(infoRows().indexOf('priority'),infoRows().indexOf('priority')+2)).toEqual(['priority','usageTrigger']);
    expect(window.document.querySelectorAll('[data-info-row="usageTrigger"]')).toHaveLength(1);expect(window.document.querySelector('[data-info-more] [data-info-row="usageTrigger"]')).toBeNull();
    const infoToggle=element('.detail-information [data-usage-toggle]'),infoPopup=element<HTMLElement>('#info-usagePopup');
    infoToggle.getBoundingClientRect=()=>({left:860,top:240,right:1010,bottom:272,width:150,height:32,x:860,y:240,toJSON(){}}) as DOMRect;
    Object.defineProperty(infoPopup,'offsetHeight',{configurable:true,value:130});Object.defineProperty(infoPopup,'offsetWidth',{configurable:true,value:280});
    click('.detail-information [data-usage-toggle]');expect(infoPopup.hidden).toBe(false);
    expect(Number.parseInt(infoPopup.style.left,10)+280).toBeLessThanOrEqual(window.innerWidth-8);
    expect(element<HTMLSelectElement>('#info-usageWindow').value).toBe('weekly');expect(element<HTMLInputElement>('#info-usageMinutes').value).toBe('90');
    commit('#info-usageMinutes','30');await wait(()=>expect(server.service.task(id).usageTrigger?.withinMinutes).toBe(30));
    expect(element<HTMLElement>('#info-usagePopup').hidden).toBe(false);
    commit('#info-usageWindow','short');await wait(()=>expect(server.service.task(id).usageTrigger).toMatchObject({window:'short',windowMinutes:300,withinMinutes:30}));
    commit('#info-usageMode','reset');
    await wait(()=>expect(server.service.task(id).usageTrigger).toMatchObject({mode:'reset',resetsAt:new Date((now+3600)*1000).toISOString()}));
    expect(element<HTMLElement>('#info-usagePopup .usage-trigger-minutes').hidden).toBe(true);
    expect(element('.detail-information .usage-trigger-summary').textContent).toContain('Kota yenilenince');
    commit('#info-usageMode','before');await wait(()=>expect(server.service.task(id).usageTrigger?.mode).toBeUndefined());
    commit('#info-usageProvider','');await wait(()=>expect(server.service.task(id).usageTrigger).toBeUndefined());
    // The open popup defers the re-render; closing it lets the row move back under More settings.
    click('.detail-information [data-usage-toggle]');window.eval('renderDetail()');
    await wait(()=>expect(window.document.querySelector('[data-info-more] [data-info-row="usageTrigger"]')).not.toBeNull());
    expect(window.document.querySelectorAll('[data-info-row="usageTrigger"]')).toHaveLength(1);expect(infoRows()).not.toContain('usageTrigger');
    expect(element('#info-save-status').textContent).not.toBe('');
  });
  it('hides the agent library, skills and workflows until the library is turned on', async () => {
    expect(element('.library-nav').hidden).toBe(true);
    await createProject();await createTask('Plain task');click('[data-detail-tab="info"]');
    for(const selector of ['#info-agentId','input[name="info-skillIds"]','#info-workflowId','#info-deployRequested','#issue-workflow-title','#info-terminalMode'])expect(window.document.querySelector(selector),selector).toBeNull();
    expect(element('#issue-git-title').textContent).toBe('Git');expect(element('#issue-git-title').closest('.issue-panel')?.querySelector('#info-baseBranch')).not.toBeNull();
    const agent=server.service.catalog.createAgent({name:'Visible agent',provider:'codex'});server.service.workflows.create({name:'Visible workflow',steps:[{id:'one',name:'Implement',agentId:agent.id,instructions:'',condition:'always'}]});
    await wait(()=>expect(window.document.querySelector('#info-agentId')).not.toBeNull());
    expect(window.document.querySelector('#issue-workflow-title')).toBeNull();
    await withLibrary();expect(element('.library-nav').hidden).toBe(false);
    click(`[data-open-task="${server.service.snapshot().tasks[0]!.id}"]`);click('[data-detail-tab="info"]');
    await wait(()=>expect(element('#issue-workflow-title').closest('.issue-panel')?.querySelector('#info-workflowId')).not.toBeNull());
    expect(element('#issue-workflow-title').closest('.issue-panel')?.querySelector('#info-baseBranch')).toBeNull();
    const id=server.service.snapshot().tasks[0]!.id;server.service.updateTask(id,{provider:'command',agentId:null,command:{executable:process.execPath,args:['-e','setTimeout(()=>{},200)']},terminalMode:'stream'});
    const run=server.service.startTask(id);await wait(()=>expect(element(`#issue-run-title`).closest('.issue-panel')?.querySelector(`[data-run-summary="${run.id}"]`)).not.toBeNull());await server.service.stop(run.id);
  });
  it('refreshes provider models only on request and offers them in model pickers', async () => {
    const list=vi.spyOn(server.service.providerModels,'list').mockResolvedValue({models:[{id:'claude-next-1',name:'Next 1'}],refreshedAt:new Date().toISOString(),source:'Claude Code model catalog'});
    await createProject();expect(list).not.toHaveBeenCalled();
    click('#settings-button');click('#settings-tab-providers');expect(element('[data-provider-models="claude"]').textContent).toContain('Önerilen model listesi');
    click('[data-provider-models-refresh="claude"]');
    await wait(()=>expect(element('[data-provider-models="claude"]').textContent).toContain('Claude Code model catalog'));
    expect(list).toHaveBeenCalledTimes(1);expect(list).toHaveBeenCalledWith('claude');expect(server.service.snapshot().providerModels?.claude?.models).toEqual([{id:'claude-next-1',name:'Next 1'}]);
    click('#agents-nav');click('#create-task');const field=element<HTMLSelectElement>('#field-provider');field.value='claude';field.dispatchEvent(new window.Event('change',{bubbles:true}) as unknown as Event);
    const options=[...element<HTMLSelectElement>('#field-model-choice').options];expect(options.map(option=>option.value)).toContain('claude-next-1');expect(options.map(option=>option.value)).not.toContain('claude-opus-5-5');
    expect(options.find(option=>option.value==='claude-next-1')?.textContent).toBe('Next 1 · claude-next-1');expect(list).toHaveBeenCalledTimes(1);
  });
  it('edits project provider overrides and model merge preferences independently from global settings', async () => {
    server.service.store.state.providerModels={codex:{models:[{id:'strong'},{id:'weak'}],refreshedAt:new Date().toISOString(),source:'test'}};
    await createProject();const project=server.service.snapshot().projects[0]!;
    click('#settings-button');click('#settings-tab-providers');click('[data-provider-models-manage="codex"]');
    click('[name="modelAutoMerge"][value="strong"]');submit('#modal form');
    await wait(()=>expect(element('#modal').hasAttribute('open')).toBe(false));click('#settings-save');
    await wait(()=>expect(server.service.snapshot().settings.modelAutoMerge?.codex?.strong).toBe(true));
    click('#settings-back');click('#project-tab-settings');click('#settings-tab-providers');
    click('#provider-default-claude');expect(element('[data-provider-card="claude"] .default-badge')).not.toBeNull();expect(window.document.querySelector('[name^="providerEnv-"]')).toBeNull();
    edit('#provider-args-claude','--verbose');
    server.service.updateSettings({defaultModels:{codex:'new-global'}});
    await wait(()=>expect(window.eval('projectProviderSnapshot().defaultModels.codex')).toBe('new-global'));
    click('[data-provider-models-manage="codex"]');
    expect(element<HTMLInputElement>('[name="modelAutoMerge"][value="strong"]').checked).toBe(true);
    click('[name="modelAutoMerge"][value="strong"]');click('[name="modelAutoMerge"][value="weak"]');submit('#modal form');
    await wait(()=>expect(element('#modal').hasAttribute('open')).toBe(false));
    expect(element('[data-provider-card="claude"] .default-badge')).not.toBeNull();submit('#project-settings-form');
    await wait(()=>expect(server.service.project(project.id).providerSettings).toMatchObject({defaultProvider:'claude',providerArgs:{claude:['--verbose']},modelAutoMerge:{codex:{strong:false,weak:true}}}));
    expect(server.service.project(project.id).providerSettings?.defaultModels?.codex).toBeUndefined();
    expect(server.service.snapshot().settings.defaultProvider).toBe('codex');expect(server.service.snapshot().settings.modelAutoMerge?.codex?.strong).toBe(true);
    await wait(()=>expect(element('#project-settings-save-state').textContent).toBe('Tüm değişiklikler kaydedildi'));
    click('[data-provider-models-manage="codex"]');click('[data-reset-model-merge]');
    expect(element<HTMLInputElement>('[name="modelAutoMerge"][value="strong"]').checked).toBe(true);
    expect(element<HTMLInputElement>('[name="modelAutoMerge"][value="weak"]').checked).toBe(false);
    submit('#modal form');await wait(()=>expect(element('#modal').hasAttribute('open')).toBe(false));submit('#project-settings-form');
    await wait(()=>expect(server.service.project(project.id).providerSettings?.modelAutoMerge?.codex).toBeUndefined());
    await wait(()=>expect(element('#project-settings-save-state').textContent).toBe('Tüm değişiklikler kaydedildi'));
    click('#project-providers-inherit');submit('#project-settings-form');
    await wait(()=>expect(server.service.project(project.id).providerSettings?.defaultProvider).toBeUndefined());
    expect(server.service.project(project.id).providerSettings?.modelAutoMerge?.codex?.strong).toBeUndefined();
    await wait(()=>expect(element('#project-settings-save-state').textContent).toBe('Tüm değişiklikler kaydedildi'));
    click('#provider-default-codex');submit('#project-settings-form');
    await wait(()=>expect(server.service.project(project.id).providerSettings?.defaultProvider).toBe('codex'));
    server.service.updateSettings({defaultProvider:'claude'});
    expect(server.service.createTask({projectId:project.id,title:'Explicit project default stays'}).provider).toBe('codex');
  });
  it('keeps disabled models out of new pickers even when other tasks and agents used them', async () => {
    server.service.store.state.providerModels={codex:{models:[{id:'gpt-6-luna',name:'GPT-6-Luna'},{id:'gpt-6.1-sol',name:'GPT-6.1-Sol'}],refreshedAt:new Date().toISOString(),source:'test'}};
    await createProject();const project=server.service.snapshot().projects[0]!;
    server.service.catalog.createAgent({name:'Old Luna profile',provider:'codex',model:'gpt-6-luna'});
    server.service.createTask({projectId:project.id,title:'Old Luna task',provider:'codex',model:'gpt-6-luna'});
    server.service.updateSettings({disabledModels:{codex:['gpt-6-luna']}});
    await wait(()=>expect(window.document.querySelectorAll('.task-card')).toHaveLength(1));
    click('#create-task');click('#field-model-trigger');
    expect(window.document.querySelector('#field-model-menu [data-model-value="gpt-6-luna"]')).toBeNull();
    expect([...element<HTMLSelectElement>('#field-model-choice').options].map(option=>option.value)).not.toContain('gpt-6-luna');
    expect(element('#field-model-menu').textContent).toContain('GPT-6.1-Sol');click('#close-modal');
    click('#agents-nav');click('#create-task');click('#field-model-trigger');
    expect(window.document.querySelector('#field-model-menu [data-model-value="gpt-6-luna"]')).toBeNull();click('#close-modal');
    click('#settings-button');click('#settings-tab-providers');
    expect(window.document.querySelector('[name^="providerEnv-"]')).toBeNull();
    click('[data-provider-models-manage="codex"]');
    expect(element<HTMLInputElement>('[name="enabledModel"][value="gpt-6-luna"]').checked).toBe(false);
    expect(element('[name="modelAutoMerge"]').tagName).toBe('INPUT');
    expect(window.document.querySelector('.provider-models-form select')).toBeNull();
  });
  it('toggles all provider models from the no-default row and saves the selection', async () => {
    server.service.store.state.providerModels={codex:{models:[{id:'gpt-6.1-sol'},{id:'gpt-plain'}],refreshedAt:new Date().toISOString(),source:'test'}};
    server.service.store.state.settings.disabledModels={codex:['gpt-plain']};
    delete server.service.store.state.settings.defaultModels?.codex;
    broadcastEdits();
    await createProject();click('#settings-button');click('#settings-tab-providers');click('[data-provider-models-manage="codex"]');
    const master=element<HTMLInputElement>('[data-toggle-all-models]');
    expect(master.checked).toBe(false);
    expect(master.closest('.provider-model-row')?.textContent).toContain('Sağlayıcı varsayılanı');
    master.click();expect(element<HTMLInputElement>('[name="enabledModel"][value="gpt-6.1-sol"]').checked).toBe(true);expect(element<HTMLInputElement>('[name="enabledModel"][value="gpt-plain"]').checked).toBe(true);
    element<HTMLInputElement>('[name="enabledModel"][value="gpt-plain"]').click();expect(master.checked).toBe(false);master.click();expect(element<HTMLInputElement>('[name="enabledModel"][value="gpt-plain"]').checked).toBe(true);
    master.click();expect(element<HTMLInputElement>('[name="enabledModel"][value="gpt-6.1-sol"]').checked).toBe(false);expect(element<HTMLInputElement>('[name="enabledModel"][value="gpt-plain"]').checked).toBe(false);
    expect(element<HTMLInputElement>('[name="defaultModel"][value=""]').checked).toBe(true);
    click('[name="defaultModel"][value="gpt-plain"]');
    expect(element<HTMLInputElement>('[name="enabledModel"][value="gpt-plain"]').checked).toBe(true);
    click('[name="enabledModel"][value="gpt-plain"]');
    expect(element<HTMLInputElement>('[name="defaultModel"][value=""]').checked).toBe(true);
    submit('#modal form');await wait(()=>expect(element('#modal').hasAttribute('open')).toBe(false));
    expect(element('#settings-save-status').textContent).toBe('Kaydedilmemiş değişiklikler var');
    expect(element('#error-banner').textContent).toBe('');
    submit('#settings-form');await wait(()=>expect(element('#settings-save-status').textContent).toBe('Kaydedildi'));
    expect(server.service.snapshot().settings.disabledModels?.codex).toEqual(['gpt-6.1-sol','gpt-plain']);
    click('#settings-back');click('#create-task');click('#field-model-trigger');
    expect(window.document.querySelector('#field-model-menu [data-model-value="gpt-plain"]')).toBeNull();
    expect(window.document.querySelector('#field-model-menu [data-model-value="gpt-6.1-sol"]')).toBeNull();
  });
  it('manages project labels on their settings page and keeps task labels in step', async () => {
    await createProject();const project=server.service.snapshot().projects[0]!;const task=server.service.createTask({projectId:project.id,title:'Labelled',tags:['bug']});
    click('#project-tab-settings');click('#settings-tab-tracking');click('#settings-subtab-project-tracking-labels');expect(element('#settings-panel-tracking').hidden).toBe(false);expect(element('#settings-subpanel-project-tracking-labels').hidden).toBe(false);
    await wait(()=>expect(element('#project-labels-list').textContent).toContain('bug'));expect(element('#project-labels-remote').textContent).toContain('Proje GitHub ile bağlanınca');
    input('#project-label-new-name','feature');input('#project-label-new-description','New work');click('[data-label-create]');
    await wait(()=>expect(server.service.project(project.id).labels?.map(label=>label.name)).toEqual(['bug','feature']));expect(server.service.project(project.id).labels?.[1]).toMatchObject({color:'0075ca',description:'New work'});
    expect(element('#project-settings-save-state').textContent).toBe('');
    await wait(()=>expect(window.document.querySelector('[data-label-row="bug"] [data-label-edit]')).not.toBeNull());click('[data-label-row="bug"] [data-label-edit]');input('[data-label-edit-name]','defect');click('[data-label-save]');
    await wait(()=>expect(server.service.task(task.id).tags).toEqual(['defect']));
    await wait(()=>expect(window.document.querySelector('[data-label-row="defect"] [data-label-delete]')).not.toBeNull());click('[data-label-row="defect"] [data-label-delete]');await confirmDialog();
    await wait(()=>expect(server.service.task(task.id).tags).toEqual([]));expect(server.service.project(project.id).labels?.map(label=>label.name)).toEqual(['feature']);
  });
  it('manages milestones in project settings, creates tasks in the current milestone and moves tasks between milestones', async () => {
    await createProject();const project=server.service.snapshot().projects[0]!;
    click('#project-tab-settings');click('#settings-tab-tracking');click('#settings-subtab-project-tracking-milestones');expect(element('#settings-panel-tracking').hidden).toBe(false);expect(element('#settings-subpanel-project-tracking-labels').hidden).toBe(true);
    input('#project-milestone-new-title','Sprint 1');input('#project-milestone-new-due','2026-12-01');click('[data-milestone-create]');
    await wait(()=>expect(server.service.project(project.id).milestones?.map(milestone=>milestone.title)).toEqual(['Sprint 1']));
    input('#project-milestone-new-title','Sprint 2');click('[data-milestone-create]');
    await wait(()=>expect(server.service.project(project.id).milestones).toHaveLength(2));expect(element('#project-settings-save-state').textContent).toBe('');
    const [first,second]=server.service.project(project.id).milestones!;expect(server.service.project(project.id).currentMilestoneId).toBe(first!.id);
    await wait(()=>expect(element(`[data-milestone-row="${first!.id}"]`).textContent).toContain('Geçerli'));
    click('#project-tab-board');click('#create-task');expect(element<HTMLSelectElement>('#field-milestoneId').value).toBe(first!.id);
    input('#field-title','Milestone task');submit('#modal form');
    await wait(()=>expect(server.service.snapshot().tasks.find(task=>task.title==='Milestone task')?.milestoneId).toBe(first!.id));
    const task=server.service.snapshot().tasks.find(item=>item.title==='Milestone task')!;
    await wait(()=>expect(element(`[data-open-task="${task.id}"] .milestone-chip`).textContent).toContain('Sprint 1'));
    // The board filters by milestone, and a selection moves to another milestone at once.
    edit('#milestone-filter',second!.id);await wait(()=>expect(window.document.querySelector(`[data-open-task="${task.id}"]`)).toBeNull());
    edit('#milestone-filter','');await wait(()=>expect(window.document.querySelector(`[data-open-task="${task.id}"]`)).not.toBeNull());
    click(`[data-open-task="${task.id}"] [data-select-task]`);await wait(()=>expect(element('#bulk-task-milestone').hidden).toBe(false));
    edit('#bulk-task-milestone',second!.id);await wait(()=>expect(server.service.task(task.id).milestoneId).toBe(second!.id));
    await wait(()=>expect(element(`[data-open-task="${task.id}"] .milestone-chip`).textContent).toContain('Sprint 2'));click(`[data-open-task="${task.id}"]`);click('[data-detail-tab="info"]');expect(element<HTMLSelectElement>('#info-milestoneId').value).toBe(second!.id);
    commit('#info-milestoneId','');await wait(()=>expect(server.service.task(task.id).milestoneId).toBeUndefined());
    // Closing the current milestone makes the next open one current.
    click('#close-panel');click('#project-tab-settings');click('#settings-tab-tracking');click('#settings-subtab-project-tracking-milestones');click(`[data-milestone-row="${first!.id}"] [data-milestone-toggle]`);
    await wait(()=>expect(server.service.project(project.id).currentMilestoneId).toBe(second!.id));expect(server.service.project(project.id).milestones![0]!.state).toBe('closed');
    // Opening the board starts on the current milestone; clearing the filters shows every milestone.
    // The board picks its filter when it opens, so the renderer must have received the new current milestone first.
    await wait(()=>expect(window.eval(`state.projects.find(item=>item.id===${JSON.stringify(project.id)})?.currentMilestoneId`)).toBe(second!.id));
    click('#project-tab-board');click(`[data-project="${project.id}"]`);await wait(()=>expect(element<HTMLSelectElement>('#milestone-filter').value).toBe(second!.id));
    expect(window.document.querySelector(`[data-open-task="${task.id}"]`)).toBeNull();
    click('[data-clear-board-filters]');await wait(()=>expect(element<HTMLSelectElement>('#milestone-filter').value).toBe(''));
    await wait(()=>expect(window.document.querySelector(`[data-open-task="${task.id}"]`)).not.toBeNull());
  });
  it('debounces issue ID search on the actual server and imports remote Blocked by only on Save', async () => {
    await createProject();const project=server.service.snapshot().projects[0]!;server.service.updateProject(project.id,{connection:{host:'github',repository:'owner/repo',owner:'owner',number:1}});
    vi.spyOn(ControlGitHub.prototype,'lookupIssue').mockResolvedValue({number:77,title:'Existing issue blocker',body:'Remote issue',url:'https://github.com/owner/repo/issues/77',state:'open',nodeId:'I_77'});
    const search=vi.spyOn(server.service,'searchTasks');click('#create-task');input('#field-title','Wait for external issue');
    for(const value of ['#7','#77']){input('#blocked-by-search',value);element('#blocked-by-search').dispatchEvent(new window.Event('input',{bubbles:true}) as unknown as Event);}
    expect(search).not.toHaveBeenCalled();await wait(()=>expect(element('#blocked-by-results').textContent).toContain('Existing issue blocker'));
    expect(search).toHaveBeenCalledTimes(1);expect(search.mock.calls[0]?.[0]).toMatchObject({projectId:project.id,q:'#77'});expect(server.service.snapshot().tasks).toHaveLength(0);
    click('[data-dependency-result="0"]');expect(element<HTMLInputElement>('input[name="dependencyRefs"]').value).toBe('#77');expect(server.service.snapshot().tasks).toHaveLength(0);
    submit('#task-editor-form');await wait(()=>expect(server.service.snapshot().tasks).toHaveLength(2));const child=server.service.snapshot().tasks.find(task=>task.title==='Wait for external issue')!;expect(server.service.task(child.dependsOn[0]!).workItem?.number).toBe(77);expect(child.status).toBe('backlog');
    await wait(()=>expect(element('#modal').hasAttribute('open')).toBe(false));
    // The dialog closes before the board receives the new task.
    await wait(()=>expect(window.document.querySelector(`[data-open-task="${child.id}"]`)).not.toBeNull());click(`[data-open-task="${child.id}"]`);click('[data-detail-tab="info"]');const blocker=child.dependsOn[0]!;
    expect(element('[data-info-row="blocked"]').textContent).toContain('Existing issue blocker');click(`[data-info-remove-dependency="${blocker}"]`);await wait(()=>expect(server.service.task(child.id).dependsOn).toEqual([]));
    await wait(()=>expect(element('[data-info-row="blocked"]').textContent).not.toContain('Existing issue blocker'));
    input('#info-blocked-search','#77');element('#info-blocked-search').dispatchEvent(new window.Event('input',{bubbles:true}) as unknown as Event);
    await wait(()=>expect(element('#info-blocked-results').textContent).toContain('Existing issue blocker'));expect(element('#info-blocked-results .dependency-reference').textContent).toBe('#77');click('[data-info-dependency-result="0"]');await wait(()=>expect(server.service.task(child.id).dependsOn).toEqual([blocker]));
  });
  it('preserves board column scroll when opening, updating and closing task details', async () => {
    await createProject();const project=server.service.snapshot().projects[0]!;
    const tasks=Array.from({length:12},(_,index)=>server.service.createTask({projectId:project.id,title:`Scroll task ${index}`}));
    server.service.createTask({projectId:project.id,title:'Ready scroll task',status:'ready'});
    await wait(()=>expect(window.document.querySelectorAll('.task-card')).toHaveLength(13));
    const backlog=()=>element('[data-board-column="backlog"]'),ready=()=>element('[data-board-column="ready"]');
    backlog().scrollTop=640;ready().scrollTop=80;
    const assertScroll=()=>{expect(backlog().scrollTop).toBe(640);expect(ready().scrollTop).toBe(80);};
    click(`[data-open-task="${tasks[10]!.id}"]`);assertScroll();
    expect(element(`[data-open-task="${tasks[10]!.id}"]`).classList.contains('selected')).toBe(true);
    server.service.updateTask(tasks[0]!.id,{title:'Updated while details are open'});
    await wait(()=>expect(backlog().textContent).toContain('Updated while details are open'));assertScroll();
    click('#close-panel');assertScroll();
    click(`[data-open-task="${tasks[11]!.id}"]`);assertScroll();
    click('#close-panel');assertScroll();
  });
  it('releases large history pages on navigation, preserving live records and reloading the board', async () => {
    await createProject();
    const projectId=server.service.snapshot().projects[0]!.id;
    const task=server.service.createTask({projectId,title:'Stored backlog'});
    const live=server.service.createTask({projectId,title:'Under review',status:'review',autoStart:false});
    await wait(()=>expect(window.document.querySelectorAll('.task-card')).toHaveLength(2));
    window.eval(`mergeLoadedRecords({runs:Array.from({length:RECORD_PAGE_MAX},(_,i)=>({id:'old-'+i,taskId:'${task.id}',status:'completed'})),
      questions:[{id:'answered',taskId:'${task.id}',status:'answered'}]})`);
    click('#project-tab-settings');
    expect(window.eval('state.tasks.map(task=>task.id)')).toEqual([live.id]);
    expect(window.eval("state.runs.length+state.questions.length")).toBe(0);
    click('#project-tab-board');
    await wait(()=>expect(window.document.querySelectorAll('.task-card')).toHaveLength(2));
  });
  it('updates held history on a full live broadcast without loading unrelated history', async () => {
    await createProject();
    const task=server.service.createTask({projectId:server.service.snapshot().projects[0]!.id,title:'Original'});
    await wait(()=>expect(element('.task-card').textContent).toContain('Original'));
    window.eval(`applyState({schemaVersion:state.schemaVersion,tasks:[]},null,{records:{tasks:{upsert:[
      {...taskById('${task.id}'),title:'Changed'},
      {...taskById('${task.id}'),id:'unrelated',projectId:'elsewhere'}
    ]}}})`);
    expect(element('.task-card').textContent).toContain('Changed');
    expect(window.eval("taskById('unrelated')")).toBeFalsy();
  });
  it('uses the default offcanvas with focus restore, Escape, backdrop, edit/delete, and removes the task only after confirmed deletion', async () => {
    await createProject();await createTask('Offcanvas task');click('#close-panel');element('.task-card').focus();click('.task-card');
    expect(element('#task-panel').getAttribute('role')).toBe('dialog');expect(element('#task-panel').getAttribute('aria-modal')).toBe('true');expect(element('.app-shell').classList.contains('inline-session')).toBe(false);
    element('#close-panel').focus();element('#close-panel').dispatchEvent(new window.KeyboardEvent('keydown',{key:'Tab',bubbles:true,cancelable:true}) as unknown as Event);
    click('#close-panel');expect(element('#task-panel').hidden).toBe(true);expect(window.document.activeElement?.classList.contains('task-card')).toBe(true);
    click('.task-card');element('#task-panel').dispatchEvent(new window.KeyboardEvent('keydown',{key:'Escape',bubbles:true}) as unknown as Event);expect(element('#task-panel').hidden).toBe(true);
    click('.task-card');expect(window.document.querySelector('[data-action="inline-session"]')).toBeNull();expect([...window.document.querySelectorAll('#task-panel [data-detail-tab]')].map(tab=>tab.textContent)).toEqual(['Bilgiler','Sohbet','Agent Console']);
    expect(window.document.querySelector('[data-action="edit-task"]')).toBeNull();click('[data-detail-tab="info"]');expect(element<HTMLInputElement>('#info-title').value).toBe('Offcanvas task');
    // Escape inside an inline field reverts that field instead of closing the panel.
    element<HTMLInputElement>('#info-title').value='Discarded title';element('#info-title').dispatchEvent(new window.KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}) as unknown as Event);
    expect(element('#task-panel').hidden).toBe(false);expect(element<HTMLInputElement>('#info-title').value).toBe('Offcanvas task');
    click('.panel-actions [data-action="delete-task"]');expect(element('#modal').textContent).toContain('Blocked by');expect(server.service.snapshot().tasks).toHaveLength(1);submit('#modal form');
    await wait(()=>expect(server.service.snapshot().tasks).toHaveLength(0));await wait(()=>expect(window.document.querySelector('.task-card')).toBeNull());
    // The stream can remove the card before the DELETE handler finishes refreshing and closes the dialog.
    await wait(()=>expect(element('#modal').hasAttribute('open')).toBe(false));expect(element('#task-panel').hidden).toBe(true);
    const css=await uiStyleSource();expect(css).toContain('width:var(--task-panel-width,60%);min-width:560px');
  });
  it('deletes a referenced task and drops it from the Blocked by list of its dependents', async () => {
    await createProject();const project=server.service.snapshot().projects[0]!;const blocker=server.service.createTask({projectId:project.id,title:'Referenced blocker'});const child=server.service.createTask({projectId:project.id,title:'Dependent task',dependsOn:[blocker.id]});
    await wait(()=>expect(window.document.querySelectorAll('.task-card')).toHaveLength(2));click('[data-open-task="'+blocker.id+'"]');click('[data-action="delete-task"]');submit('#modal form');
    await wait(()=>expect(server.service.snapshot().tasks).toHaveLength(1));expect(server.service.task(child.id).dependsOn).toEqual([]);await wait(()=>expect(window.document.querySelectorAll('.task-card')).toHaveLength(1));
  });
  it('offers to delete the linked GitHub issue with the task, checked by default', async () => {
    await createProject();const project=server.service.snapshot().projects[0]!;const linked=server.service.createTask({projectId:project.id,title:'Linked issue task'});server.service.task(linked.id).workItem={number:42,remoteId:'I_42'};const kept=server.service.createTask({projectId:project.id,title:'Kept issue task'});server.service.task(kept.id).workItem={number:43,remoteId:'I_43'};
    const remove=vi.spyOn(ControlGitHub.prototype,'deleteIssue').mockResolvedValue();
    await wait(()=>expect(window.document.querySelectorAll('.task-card')).toHaveLength(2));click('[data-open-task="'+linked.id+'"]');click('[data-action="delete-task"]');
    expect(element<HTMLInputElement>('#modal [name="deleteIssue"]').checked).toBe(true);expect(element('#modal').textContent).toContain('#42');submit('#modal form');
    await wait(()=>expect(remove).toHaveBeenCalledTimes(1));expect(remove.mock.calls[0]?.[1]).toMatchObject({number:42,remoteId:'I_42'});
    await wait(()=>expect(window.document.querySelectorAll('.task-card')).toHaveLength(1));click('[data-open-task="'+kept.id+'"]');click('[data-action="delete-task"]');element<HTMLInputElement>('#modal [name="deleteIssue"]').checked=false;submit('#modal form');
    await wait(()=>expect(server.service.snapshot().tasks).toHaveLength(0));expect(remove).toHaveBeenCalledTimes(1);remove.mockRestore();
  });
  it('downloads all GitHub issues from project settings without a GitHub Project connection', async () => {
    await createProject();const project=server.service.snapshot().projects[0]!;
    vi.spyOn(ControlGitHub.prototype,'repositorySlug').mockResolvedValue('owner/repo');
    const issues=vi.spyOn(ControlGitHub.prototype,'issues').mockResolvedValue([{number:5,node_id:'I_5',author_association:'OWNER',title:'Remote bug',body:'From GitHub',html_url:'https://github.com/owner/repo/issues/5',state:'open',labels:[]}]);
    click('#project-tab-settings');click('#settings-tab-git');click('#settings-subtab-project-git-code-host-github');
    const button=element<HTMLButtonElement>('[data-code-host-download="github"]');expect(button.hidden).toBe(false);expect(button.textContent).toBe('↓ Tüm issue kayıtlarını indir');expect(element('[data-code-host-sync="github"]').hidden).toBe(true);click('[data-code-host-download="github"]');
    await wait(()=>expect(server.service.snapshot().tasks.map(task=>[task.projectId,task.title,task.workItem?.number])).toEqual([[project.id,'Remote bug',5]]));expect(issues).toHaveBeenCalledWith('owner/repo');
    await wait(()=>expect(button.disabled).toBe(false));
  });
  it('hides every GitHub control while the GitHub plugin is off and keeps the saved connection when project settings are saved', async () => {
    await createProject();const project=server.service.snapshot().projects[0]!;
    server.service.updateProject(project.id,{connection:{host:'github',repository:'owner/repo',owner:'owner',number:3}});
    await server.plugins.update('aiws.github',{enabled:false});
    await wait(()=>expect(element<HTMLButtonElement>('#sync-button').hidden).toBe(true));
    click('#project-tab-settings');click('#settings-tab-git');
    await wait(()=>expect(window.document.querySelector('#settings-subtab-project-git-code-host-github')).toBeNull());
    expect(window.document.querySelector('[data-code-host-download]')).toBeNull();expect(window.document.querySelector('#settings-github-enabled')).toBeNull();
    await server.plugins.update('aiws.github',{enabled:true});
    await wait(()=>expect(window.document.querySelector('#settings-subtab-project-git-code-host-github')).toBeTruthy());
    await wait(()=>expect(element<HTMLInputElement>('#settings-github-enabled').checked).toBe(true));
    expect(server.service.snapshot().projects[0]!.connection?.repository).toBe('owner/repo');
  });
  it('shows the Azure DevOps plugin’s connection form and board row in project settings and disconnects from it', async () => {
    await server.plugins.update('aiws.github',{enabled:false});await server.plugins.update('aiws.azure-devops',{enabled:true});
    await wait(()=>expect(window.eval('AIWSPlugins.codeHostUiIds()')).toEqual(['azure-devops']));
    await createProject();const project=server.service.snapshot().projects[0]!;
    server.service.updateProject(project.id,{connection:{host:'azure-devops',repository:'acme/Shop/app',areaPath:'Shop\\Web',workItemType:'User Story'}});
    click('#project-tab-settings');click('#settings-tab-git');click('#settings-subtab-project-git-code-host-azure-devops');
    await wait(()=>expect(element('[data-code-host-status="azure-devops"]').textContent).toContain('acme/Shop/app'));
    expect(element('[data-code-host-status="azure-devops"]').textContent).toContain('Pano');expect(element('[data-code-host-status="azure-devops"]').textContent).toContain('User Story · Shop\\Web');
    expect(element<HTMLInputElement>('#settings-azure-enabled').checked).toBe(true);expect(element<HTMLInputElement>('#settings-field-areaPath').value).toBe('Shop\\Web');
    expect(element<HTMLInputElement>('#settings-field-workItemType').value).toBe('User Story');
    // A state that is not a task status is refused before the page is saved.
    input('#settings-field-statuses','{"shipped":"Closed"}');submit('#project-settings-form');
    await wait(()=>expect(element('#project-settings-form .form-error').textContent).toBe('Durum eşlemesi geçerli görev durumları ve iş öğesi durum adlarından oluşmalı.'));
    const form=element('#settings-azure-enabled');input('#settings-field-statuses','{"review":"Resolved"}');submit('#project-settings-form');
    await wait(()=>expect(server.service.snapshot().projects[0]!.connection).toMatchObject({host:'azure-devops',statuses:{review:'Resolved'}}));
    // The page is built again from the saved project; turning the form off then disconnects it.
    await wait(()=>expect(element('#settings-azure-enabled')).not.toBe(form));expect(element<HTMLInputElement>('#settings-azure-enabled').checked).toBe(true);
    element<HTMLInputElement>('#settings-azure-enabled').checked=false;submit('#project-settings-form');
    await wait(()=>expect(server.service.snapshot().projects[0]?.connection).toBeFalsy());
    await server.plugins.update('aiws.azure-devops',{enabled:false});
  });
  it('shows a code host plugin’s own connection form, status rows and texts in the new project dialog, project settings and settings', async () => {
    // A fake code host: its server code registers the "forge" host, its browser module the form, the status rows and the texts.
    await server.plugins.update('aiws.github',{enabled:false});
    const plugin=join(directory,'acme.forge');await mkdir(plugin);
    await writeFile(join(plugin,'plugin.json'),JSON.stringify({id:'acme.forge',name:'Forge',version:'1.0.0',server:'server.js',main:'client.js'}));
    await writeFile(join(plugin,'server.js'),`export function activate(context){context.codeHosts.register({id:'forge',name:'Forge',
      connections:{validate:input=>({host:'forge',repository:String(input.repository),board:String(input.board||'')}),connect:async()=>({host:'forge',repository:'acme/app'})},
      workItems:{noun:'ticket',sync:async(project,tasks)=>({tasks,labels:[]}),download:async()=>({repository:'acme/app',tasks:[],labels:[],untrusted:0}),lookup:async()=>{throw new Error('No ticket.');}}});}`);
    await writeFile(join(plugin,'client.js'),`export function activate(aiws){aiws.codeHosts.register({id:'forge',
      texts:{connection:{tr:'Forge deposu ve panosu.',en:'Forge repository and board.'},settings:'Forge eşitlemesi.',trigger:'Forge tetikleyici açıklaması.'},
      statusRows:project=>[{label:'Pano',value:project.connection?.board||'—'}],
      connectionForm:{render(container,ctx){
        const saved=ctx.project?.connection?.host==='forge'?ctx.project.connection:null;
        container.innerHTML='<label class="checkbox-field"><input type="checkbox" id="'+ctx.prefix+'forge-on"'+(saved?' checked':'')+'> Forge</label><input id="'+ctx.prefix+'forge-repository" value="'+aiws.ui.esc(saved?.repository||'')+'"><input id="'+ctx.prefix+'forge-board" value="'+aiws.ui.esc(saved?.board||'')+'">';
        const field=name=>container.querySelector('#'+ctx.prefix+'forge-'+name),on=()=>field('on').checked,repository=()=>field('repository').value.trim();
        return {validate:()=>on()&&!/^[^/]+\\/[^/]+$/.test(repository())?'Forge deposunu owner/repo biçiminde gir.':null,collect:()=>on()?{repository:repository(),board:field('board').value.trim()}:null,summary:()=>[{label:'Forge',value:on()?repository():'Yerel'}]};
      }}});}`);
    await server.plugins.install({path:plugin});
    await wait(()=>expect(window.eval('AIWSPlugins.codeHostUiIds()'),JSON.stringify(window.eval('AIWSPlugins.list()'))).toEqual(['forge']));
    await wait(()=>expect(window.eval('state.codeHosts.filter(host=>host.enabled).map(host=>host.id)')).toEqual(['forge']));
    // The new project dialog: the host's subtab and form, its validation message and its summary rows.
    click('#create-project');click('#new-project-tab-git');
    expect(element('#settings-subtab-new-project-git-code-host-forge').textContent).toBe('Forge');expect(window.document.querySelector('[id^="settings-subtab-new-project-git-code-host-"]:not(#settings-subtab-new-project-git-code-host-forge)')).toBeNull();
    expect(element('#settings-subpanel-new-project-git-code-host-forge .settings-subpanel-description').textContent).toBe('Forge deposu ve panosu.');
    input('#field-name','Forge project');input('#field-repositoryPath',directory);(element<HTMLInputElement>('#forge-on')).checked=true;input('#forge-repository','not a slug');submit('#modal form');
    await wait(()=>expect(element('#modal .form-error').textContent).toBe('Forge deposunu owner/repo biçiminde gir.'));expect(server.service.snapshot().projects).toHaveLength(0);
    input('#forge-repository','acme/app');input('#forge-board','B1');click('#new-project-tab-review');
    expect(element('#new-project-summary').textContent).toContain('Forge');expect(element('#new-project-summary').textContent).toContain('acme/app');
    submit('#modal form');
    await wait(()=>expect(server.service.snapshot().projects[0]?.connection).toEqual({host:'forge',repository:'acme/app',board:'B1'}));
    // Project settings: the status card names the host and shows its rows; the form opens with the saved connection.
    await wait(()=>expect(element('#breadcrumb-project').textContent).toBe('Forge project'));
    click('#project-tab-settings');click('#settings-tab-git');click('#settings-subtab-project-git-code-host-forge');
    expect(element('#settings-panel-git').textContent).toContain('Branch, birleştirme, worktree ve Forge bağlantısı.');
    await wait(()=>expect(element('[data-code-host-status="forge"]').textContent).toContain('Forge · acme/app'));
    expect(element('[data-code-host-status="forge"]').textContent).toContain('Pano');expect(element('[data-code-host-status="forge"]').textContent).toContain('B1');
    expect(element<HTMLButtonElement>('[data-code-host-sync="forge"]').hidden).toBe(false);expect(element('[data-code-host-sync="forge"]').textContent).toBe('↻ Forge eşitle');
    expect(element('[data-code-host-download="forge"]').textContent).toBe('↓ Tüm ticket kayıtlarını indir');
    expect(element<HTMLInputElement>('#settings-forge-on').checked).toBe(true);expect(element<HTMLInputElement>('#settings-forge-board').value).toBe('B1');
    expect(element('#settings-subpanel-project-git-code-host-forge').textContent).not.toContain('GitHub');
    // The project's automatic start of new tickets sits under the connected host's form and saves with the page.
    const intake='[data-code-host-intake="forge"]',autoStart=()=>element<HTMLInputElement>(`${intake} input[name="autoStartWorkItems"]`);
    expect(element(intake).textContent).toContain('Yeni ticket kayıtlarını otomatik başlat');expect(element(intake).textContent).toContain('Forge üzerinde açtığı ticket kayıtları');expect(autoStart().checked).toBe(false);
    // Next to it: whether only people whose linked account allows it may start work from the host.
    const linkedOnly=()=>element<HTMLInputElement>(`${intake} input[name="linkedUsersOnly"]`);
    expect(element(intake).textContent).toContain('Yalnız Forge hesabı bağlı ve bu projede yetkisi olan kullanıcılar');expect(linkedOnly().checked).toBe(false);
    const saved=element(intake);autoStart().checked=true;linkedOnly().checked=true;input('#settings-field-autoStartLabel','ai-ready');submit('#project-settings-form');
    await wait(()=>expect(server.service.snapshot().projects[0]).toMatchObject({autoStartWorkItems:true,autoStartLabel:'ai-ready',linkedUsersOnly:true,connection:{host:'forge'}}));
    // The page is built again from the saved project.
    await wait(()=>expect(element(intake)).not.toBe(saved));expect(autoStart().checked).toBe(true);expect(linkedOnly().checked).toBe(true);expect(element<HTMLInputElement>('#settings-field-autoStartLabel').value).toBe('ai-ready');
    const labelled=element(intake);input('#settings-field-autoStartLabel','');linkedOnly().checked=false;submit('#project-settings-form');
    await wait(()=>expect(server.service.snapshot().projects[0]).not.toHaveProperty('autoStartLabel'));expect(server.service.snapshot().projects[0]!.autoStartWorkItems).toBe(true);expect(server.service.snapshot().projects[0]).not.toHaveProperty('linkedUsersOnly');
    // Turning the host's form off disconnects the project; the option has no place without a connection.
    await wait(()=>expect(element(intake)).not.toBe(labelled));
    (element<HTMLInputElement>('#settings-forge-on')).checked=false;submit('#project-settings-form');
    await wait(()=>expect(server.service.snapshot().projects[0]?.connection).toBeFalsy());
    await wait(()=>expect(window.document.querySelector(intake)).toBeNull());
    // Settings → Git: the app's sync settings, named after the host, with the host's own texts.
    click('#settings-button');click('[data-settings-tab="git"]');
    expect(element('#settings-subtab-work-git-code-hosts').textContent).toBe('Forge');expect(element('label[for="field-autoSyncSeconds"]').textContent).toBe('Forge eşitleme aralığı (saniye)');
    expect(element('label[for="field-agentTrigger"]').textContent).toBe('Forge AI çağrısı');expect(element('#settings-subpanel-work-git-code-hosts').textContent).toContain('Forge tetikleyici açıklaması.');
    expect(element('#settings-subpanel-work-git-code-hosts .settings-subpanel-description').textContent).toBe('Forge eşitlemesi.');
    // The change detection mode is offered only while a host takes webhooks; Forge has none.
    expect(window.document.querySelector('#field-changeDetection')).toBeNull();
    // The repository claims switch likewise needs a host that records claims.
    expect(window.document.querySelector('#field-controllerClaims')).toBeNull();
    const mode=window.document.createElement('div');mode.innerHTML=window.eval(`changeDetectionField('both')`);
    expect([...mode.querySelectorAll('option')].map(option=>[option.value,option.hasAttribute('selected')])).toEqual([['polling',false],['webhook',false],['both',true]]);
    // Under the sync settings: what automatic sync watches and the budget the host has left.
    await wait(()=>expect(element('#code-host-polling').textContent).toBe(server.service.snapshot().settings.autoSyncSeconds?'Henüz izlenen bağlı proje yok.':'Otomatik eşitleme kapalı.'));
    const polling=window.document.createElement('div');polling.innerHTML=window.eval(`codeHostPollingMarkup(${JSON.stringify({autoSyncSeconds:30,reconcileMinutes:15,probed:2,pending:0,scopes:[{host:'forge',scope:'acme',projects:3,lastPollAt:'2026-12-16T09:00:00Z',waitingUntil:'2026-12-16T09:10:00Z',budget:[{resource:'graphql',limit:5000,remaining:4321,resetAt:'2026-12-16T10:00:00Z'}]}]})})`);
    const lines=[...polling.querySelectorAll('li')].map(item=>[...item.children].map(child=>child.textContent));
    expect(lines[0]![0]).toBe('Forge · acme');expect(lines[0]![1]).toMatch(/^3 proje · son denetim /);expect(lines[0]![2]).toMatch(/^graphql: 4\.321 \/ 5\.000 istek kaldı, /);expect(lines[0]![3]).toMatch(/^Forge beklemeyi istedi; /);
    expect(lines[1]).toEqual(['2 proje tek tek denetleniyor']);
    // The webhook endpoints: the address to give the host and the deliveries it sent, or why it takes none.
    polling.innerHTML=window.eval(`codeHostPollingMarkup(${JSON.stringify({autoSyncSeconds:30,reconcileMinutes:15,probed:0,pending:0,scopes:[],webhooks:[{host:'forge',path:'/api/code-hosts/forge/webhook',url:'https://aiws.example.com/api/code-hosts/forge/webhook',active:true,accepted:4,duplicates:1,refused:2,lastDeliveryAt:'2026-12-16T09:00:00Z'},{host:'forge',path:'/api/code-hosts/forge/webhook',active:false,error:'<b>short</b>',accepted:0,duplicates:0,refused:0}]})})`);
    const hooks=[...polling.querySelectorAll('li')].map(item=>[...item.children].map(child=>child.textContent));
    expect(hooks[0]!.slice(0,2)).toEqual(['Forge webhook','https://aiws.example.com/api/code-hosts/forge/webhook']);expect(hooks[0]![2]).toMatch(/^4 teslim alındı · 1 tekrar · 2 reddedildi · son teslim /);
    expect(hooks[1]).toEqual(['Forge webhook','/api/code-hosts/forge/webhook','Kapalı: değişiklik algılamada webhook seçili değil.','<b>short</b>']);
  });
  it('shows Blocked by on the card and focuses the blinking blocker card when clicked', async () => {
    await createProject();const project=server.service.snapshot().projects[0]!;const blocker=server.service.createTask({projectId:project.id,title:'Card blocker'});const child=server.service.createTask({projectId:project.id,title:'Card dependent',dependsOn:[blocker.id]});
    await wait(()=>expect(window.document.querySelectorAll('.task-card')).toHaveLength(2));
    const chip=element(`[data-open-task="${child.id}"] [data-focus-task="${blocker.id}"]`);expect(chip.textContent).toMatch(/^AIWS-/);expect(chip.title).toContain('Card blocker');expect(window.document.querySelector(`[data-open-task="${blocker.id}"] .card-blocked`)).toBeNull();
    click(`[data-open-task="${child.id}"] [data-focus-task="${blocker.id}"]`);const target=element(`[data-open-task="${blocker.id}"]`);
    expect(target.classList.contains('focus-blink')).toBe(true);expect(window.document.activeElement).toBe(target);expect(element('#task-panel').hidden).toBe(true);
  });
  it('opens the shared agent picker from the card agent chip and saves the chosen provider and model', async () => {
    await createProject();const project=server.service.snapshot().projects[0]!;const item=server.service.createTask({projectId:project.id,title:'Pick an agent'});
    // Profiles are listed only once at least one exists.
    server.service.catalog.createAgent({name:'Card profile',provider:'claude'});await wait(()=>expect(element('#agents-count').textContent).toBe('1'));
    await wait(()=>expect(window.document.querySelectorAll('.task-card')).toHaveLength(1));
    click(`[data-card-agent="${item.id}"]`);expect(element('#modal').hasAttribute('open')).toBe(false);expect(element('#task-panel').hidden).toBe(true);expect(element('.card-agent-picker .model-menu').classList.contains('popup-menu')).toBe(true);
    expect(element('.card-agent-picker .model-providers').textContent).toContain('Agent profili');
    click('.card-agent-picker [data-provider-value="codex"]');expect(window.document.querySelector('.card-agent-picker')).not.toBeNull();expect(server.service.snapshot().tasks[0]!.providerOverride).toBeUndefined();
    const value=element('.card-agent-picker .model-option[data-row]').dataset.modelValue!;click(`.card-agent-picker .model-option[data-model-value="${value}"]`);
    await wait(()=>expect(server.service.snapshot().tasks[0]).toMatchObject({provider:'codex',model:value}));
    expect(window.document.querySelector('.card-agent-picker')).toBeNull();
  });
  it('previews a bundled community template and creates an editable attributed profile only on Save', async () => {
    click('#agents-nav');click('[data-agent-library="templates"]');await wait(()=>expect(window.document.querySelectorAll('.template-card').length).toBeGreaterThan(100));expect(server.service.snapshot().agents).toHaveLength(0);
    input('#agent-template-search','.NET');element('#agent-template-search').dispatchEvent(new window.Event('input',{bubbles:true}) as unknown as Event);expect(window.document.querySelectorAll('.template-card').length).toBeGreaterThan(0);expect(element('#board').textContent).toContain('MIT');
    click('[data-preview-template]');expect(element('.template-preview pre').textContent?.length).toBeGreaterThan(100);expect(element('.template-preview').textContent).toContain('Revizyon:');click('#clone-agent-template');expect(server.service.snapshot().agents).toHaveLength(0);expect(element<HTMLInputElement>('#field-provider').value).toBe('codex');input('#field-name','My .NET specialist');input('#field-provider','codex');input('#field-instructions','User customized template instructions');submit('#modal form');
    await wait(()=>expect(server.service.snapshot().agents).toHaveLength(1));const agent=server.service.snapshot().agents[0]!;expect(agent.name).toBe('My .NET specialist');expect(agent.provider).toBe('codex');expect(agent.instructions).toBe('User customized template instructions');expect(agent.templateSource?.license).toBe('MIT');click('[data-agent-library="mine"]');expect(element('.library-list').textContent).toContain('My .NET specialist');
  });


  it('keeps user edits while AI refines workspace drafts, offers retry, and creates only on explicit action', async () => {
    await createProject();const profile=server.service.catalog.createAgent({name:'Draft profile',provider:'codex',instructions:'Keep useful context',context:'Project context',skillIds:[],enabled:true});
    let resolveDraft!: (value: unknown) => void;const draft=vi.spyOn(server.service,'draft').mockImplementation(()=>new Promise(resolve=>{resolveDraft=resolve;}) as never);
    await wait(()=>expect(element('#agents-count').textContent).toBe('1'));click('#ai-create-task');sendAI('Prepare a frontend task');await wait(()=>expect(draft).toHaveBeenCalledTimes(1));
    resolveDraft({reply:'First proposal',drafts:[{key:'d1',title:'AI title',description:'AI criteria',status:'backlog',priority:2,dependsOn:[],dependsOnDrafts:[]}]});
    await wait(()=>expect(element('[data-ai-draft="d1"] [data-ai-title]').textContent).toBe('AI title'));
    expect(element('[data-ai-draft="d1"] [data-ai-agent-field]').hidden).toBe(false);expect(element('[data-ai-draft="d1"] [data-ai-labels]').hidden).toBe(true);expect(element('[data-ai-draft="d1"] [data-ai-dependencies]').hidden).toBe(true);expect(element('[data-ai-draft="d1"] [data-ai-extra]').hidden).toBe(true);
    expect(element<HTMLSelectElement>('[data-ai-draft="d1"] [id$="-model-choice"]').options.length).toBeGreaterThan(1);expect(element('[data-ai-draft="d1"] .model-trigger').classList.contains('ai-select-chip')).toBe(true);
    edit('[data-ai-draft="d1"] [data-field="priority"]','1');expect(element('[data-ai-draft="d1"] [data-ai-badges]').textContent).toContain('1');
    sendAI('Make it high priority with Claude');await wait(()=>expect(draft).toHaveBeenCalledTimes(2));
    expect(draft.mock.calls[1]![1]).toMatchObject({mode:'workspace',messages:[{role:'user',text:'Prepare a frontend task'},{role:'assistant',text:'First proposal'}],drafts:[{key:'d1',title:'AI title',description:'AI criteria',priority:1,userEdited:['priority']}]});
    resolveDraft({reply:'Refined',drafts:[{key:'d1',title:'AI title 2',description:'AI criteria 2',status:'backlog',priority:3,agentId:profile.id,provider:'claude',model:'my-model',tags:['frontend'],dependsOn:[],dependsOnDrafts:[]}]});
    await wait(()=>expect(element('[data-ai-draft="d1"] [data-ai-title]').textContent).toBe('AI title 2'));
    expect(element<HTMLSelectElement>('[data-ai-draft="d1"] [data-field="priority"]').value).toBe('1');expect(element<HTMLSelectElement>('[data-ai-draft="d1"] [data-field="agentId"]').value).toBe(profile.id);
    expect(element<HTMLInputElement>('[data-ai-draft="d1"] input[name="model"]').value).toBe('my-model');expect(element('[data-ai-draft="d1"] .model-trigger').title).toContain('Claude Code');expect(element('[data-ai-draft="d1"] [data-ai-labels]').textContent).toContain('frontend');
    expect(element('[data-ai-draft="d1"] [data-ai-badges]').textContent).toContain('AI güncelledi');expect(server.service.snapshot().tasks).toHaveLength(0);expect(server.service.snapshot().runs).toHaveLength(0);
    draft.mockRejectedValueOnce(new Error('Provider is temporarily unavailable'));sendAI('Refine again');await wait(()=>expect(element('#ai-chat-log').textContent).toContain('temporarily unavailable'));
    expect(element('#ai-retry-row').hidden).toBe(false);expect(element('.ai-message.user.failed').textContent).toContain('Refine again');expect(element('[data-ai-draft="d1"] [data-ai-title]').textContent).toBe('AI title 2');expect(server.service.snapshot().tasks).toHaveLength(0);
    draft.mockResolvedValueOnce({reply:'Retried',drafts:[{key:'d1',title:'Retried title',description:'Retried description',priority:2,status:'backlog',dependsOn:[],dependsOnDrafts:[]}]} as never);click('#ai-retry');
    await wait(()=>expect(element('#ai-chat-log').textContent).toContain('Retried'));expect((draft.mock.calls.at(-1)![1] as {message:string}).message).toBe('Refine again');expect(element('#ai-chat-log').textContent).not.toContain('temporarily unavailable');expect(element('#ai-retry-row').hidden).toBe(true);
    expect(element('[data-ai-draft="d1"] [data-ai-title]').textContent).toBe('Retried title');expect(element<HTMLSelectElement>('[data-ai-draft="d1"] [data-field="priority"]').value).toBe('1');
    click('[data-ai-draft="d1"] [data-ai-remove-tag="frontend"]');expect(element('[data-ai-draft="d1"] [data-ai-labels]').hidden).toBe(true);
    click('[data-ai-draft="d1"] [data-ai-create]');await wait(()=>expect(server.service.snapshot().tasks).toHaveLength(1));
    expect(server.service.snapshot().tasks[0]).toMatchObject({title:'Retried title',description:'Retried description',priority:1,status:'backlog',agentId:profile.id,tags:[]});
    await wait(()=>expect(element('[data-ai-draft="d1"]').classList.contains('created')).toBe(true));expect(element('#project-tab-ai-count').hidden).toBe(true);expect(server.service.snapshot().runs).toHaveLength(0);
    expect(window.document.querySelector('[data-ai-draft="d1"] [data-ai-create]')).toBeNull();expect(element('[data-ai-draft="d1"]').textContent).toContain('Retried title');
  });
  it('creates AI drafts as ready in dependency order inside the milestone the board filter shows', async () => {
    await createProject();const project=server.service.snapshot().projects.find(value=>value.name==='Renderer QA')!;
    server.service.createMilestone(project.id,{title:'Sprint 1',current:true});const sprint2=server.service.createMilestone(project.id,{title:'Sprint 2'}).milestones!.find(value=>value.title==='Sprint 2')!;
    await wait(()=>expect(element('#milestone-filter').textContent).toContain('Sprint 2'));edit('#milestone-filter',sprint2.id);
    vi.spyOn(server.service,'draft').mockResolvedValueOnce({reply:'Two tasks',drafts:[{key:'api',title:'Build API',description:'API work',status:'backlog',dependsOn:[],dependsOnDrafts:[]},{key:'ui',title:'Build UI',description:'UI work',status:'backlog',dependsOn:[],dependsOnDrafts:['api']}]} as never);
    click('#ai-create-task');sendAI('Split the feature');await wait(()=>expect(window.document.querySelectorAll('[data-ai-draft]')).toHaveLength(2));
    expect(element('#ai-create-ready').hidden).toBe(false);click('#ai-create-ready');await wait(()=>expect(server.service.snapshot().tasks).toHaveLength(2));
    const tasks=server.service.snapshot().tasks,api=tasks.find(task=>task.title==='Build API')!,ui=tasks.find(task=>task.title==='Build UI')!;
    expect(ui.dependsOn).toEqual([api.id]);expect(tasks.every(task=>task.milestoneId===sprint2.id)).toBe(true);expect(ui.status).toBe('ready');
  });
  it('discards drafts without creating anything, creates dependent drafts in order, and cancels a running request', async () => {
    await createProject();const draft=vi.spyOn(server.service,'draft').mockResolvedValueOnce({reply:'Three tasks',drafts:[{key:'api',title:'Build API',description:'API work',status:'backlog',dependsOn:[],dependsOnDrafts:[]},{key:'ui',title:'Build UI',description:'UI work',status:'backlog',dependsOn:[],dependsOnDrafts:['api']},{key:'docs',title:'Write docs',description:'Docs',status:'backlog',dependsOn:[],dependsOnDrafts:[]}]} as never);
    click('#ai-create-task');sendAI('Split the feature');await wait(()=>expect(window.document.querySelectorAll('[data-ai-draft]')).toHaveLength(3));
    expect(element<HTMLButtonElement>('[data-ai-draft="ui"] [data-ai-create]').disabled).toBe(true);expect(element('[data-ai-draft="ui"] [data-ai-dependencies]').textContent).toContain('Build API');expect(element('#ai-draft-count').textContent).toBe('3');
    expect(element('[data-ai-draft="api"] [data-ai-agent-field]').hidden).toBe(true);expect(element('[data-ai-draft="ui"] [data-ai-status]').textContent).toContain('Önce bağlı olduğu taslağı oluştur');
    click('[data-ai-draft="docs"] [data-ai-discard]');expect(window.document.querySelector('[data-ai-draft="docs"]')).toBeNull();await new Promise(resolve=>setTimeout(resolve,50));expect(server.service.snapshot().tasks).toHaveLength(0);
    click('#ai-create-all');await wait(()=>expect(server.service.snapshot().tasks).toHaveLength(2));
    const tasks=server.service.snapshot().tasks,api=tasks.find(task=>task.title==='Build API')!,ui=tasks.find(task=>task.title==='Build UI')!;expect(ui.dependsOn).toEqual([api.id]);expect(tasks.every(task=>task.status==='backlog')).toBe(true);
    let resolveDraft!: (value: unknown) => void;draft.mockImplementationOnce(()=>new Promise(resolve=>{resolveDraft=resolve;}) as never);const cancel=vi.spyOn(server.service,'cancelDraft');
    sendAI('Add another task');await wait(()=>expect(draft).toHaveBeenCalledTimes(2));const requestId=(draft.mock.calls[1]![1] as {requestId:string}).requestId;expect(requestId).toBeTruthy();
    click('#ai-cancel');await wait(()=>expect(cancel).toHaveBeenCalledWith(expect.any(String),{requestId}));expect(element('#ai-progress').hidden).toBe(true);expect(element('#ai-chat-log').textContent).toContain('İstek iptal edildi');expect(element('#ai-retry-row').hidden).toBe(false);
    resolveDraft({reply:'Too late',drafts:[{key:'late',title:'Late draft',description:'Should be ignored',status:'backlog',dependsOn:[],dependsOnDrafts:[]}]});await new Promise(resolve=>setTimeout(resolve,100));
    expect(window.document.querySelector('[data-ai-draft="late"]')).toBeNull();expect(element('#ai-chat-log').textContent).not.toContain('Too late');expect(server.service.snapshot().tasks).toHaveLength(2);
    click('#ai-reset');expect(window.document.querySelectorAll('[data-ai-draft]')).toHaveLength(0);expect(element('#ai-draft-list').hidden).toBe(true);expect(element('#ai-empty').hidden).toBe(false);expect(element('#ai-empty').textContent).toContain('Ne hazırlayalım?');expect(server.service.snapshot().tasks).toHaveLength(2);
  });
  it('opens an AI draft card in the regular task editor above the sheet and links the created task to the card', async () => {
    await createProject();const project=server.service.snapshot().projects[0]!;server.service.setProjectLabels(project.id,{labels:[{name:'bug',color:'d73a4a',description:''},{name:'frontend',color:'1d76db',description:''}]});
    // The labels reach the page through the event stream; the draft card offers them only once they have arrived.
    await wait(()=>expect(window.eval(`state.projects.find(item=>item.id===${JSON.stringify(project.id)})?.labels?.length`)).toBe(2));
    vi.spyOn(server.service,'draft').mockResolvedValueOnce({reply:'One task',drafts:[{key:'one',title:'Merged task',description:'## Goal\nDo both things.',status:'backlog',priority:3,tags:['bug'],dependsOn:[],dependsOnDrafts:[]}]} as never);
    click('#ai-create-task');sendAI('Tümünü tek task olarak aç');await wait(()=>expect(window.document.querySelector('[data-ai-draft="one"]')).not.toBeNull());
    expect(element('[data-ai-draft="one"] [data-ai-agent-field]').hidden).toBe(true);expect(element('[data-ai-draft="one"] [data-ai-labels]').textContent).toContain('bug');
    edit('[data-ai-draft="one"] [data-ai-add-tag]','frontend');expect(element('[data-ai-draft="one"] [data-ai-labels]').textContent).toContain('frontend');expect(window.document.querySelector('[data-ai-draft="one"] [data-ai-add-tag]')).toBeNull();
    click('[data-ai-draft="one"] .ai-card-body');
    expect(element('#modal').hasAttribute('open')).toBe(true);expect(element('#ai-sheet').hidden).toBe(false);expect(element('[data-ai-draft="one"]').isConnected).toBe(true);
    expect(element<HTMLInputElement>('#field-title').value).toBe('Merged task');expect(element<HTMLTextAreaElement>('#field-description').value).toBe('## Goal\nDo both things.');expect(element<HTMLSelectElement>('#field-priority').value).toBe('3');expect(element<HTMLInputElement>('#field-tags').value).toBe('bug, frontend');
    expect(window.document.querySelector('#task-create-another')).toBeNull();expect(element('#task-open-ai').hidden).toBe(true);expect(element('#modal').textContent).toContain('AI taslağından dolduruldu');
    element('#field-title').dispatchEvent(new window.KeyboardEvent('keydown',{key:'Escape',bubbles:true}) as unknown as Event);expect(element('#modal').hasAttribute('open')).toBe(false);expect(window.document.querySelector('#restore-task-draft')).toBeNull();expect(element('#ai-sheet').hidden).toBe(false);
    click('[data-ai-draft="one"] [data-ai-expand]');input('#field-title','Edited in the editor');submit('#modal form');
    await wait(()=>expect(server.service.snapshot().tasks).toHaveLength(1));expect(server.service.snapshot().tasks[0]).toMatchObject({title:'Edited in the editor',priority:3,tags:['bug','frontend']});
    await wait(()=>expect(element('[data-ai-draft="one"]').classList.contains('created')).toBe(true));expect(element('#ai-sheet').hidden).toBe(false);await wait(()=>expect(element('[data-ai-draft="one"]').textContent).toContain('Edited in the editor'));
  });
  it('opens the AI workspace from the plain task editor with the typed idea and keeps drafts per project after reload', async () => {
    await createProject();click('#create-task');input('#field-title','Rough idea');input('#field-description','More detail');click('#task-open-ai');
    expect(element('#modal').hasAttribute('open')).toBe(false);expect(element('#ai-sheet').hidden).toBe(false);expect(element<HTMLTextAreaElement>('#ai-message').value).toBe('Rough idea\n\nMore detail');expect(server.service.snapshot().tasks).toHaveLength(0);
    vi.spyOn(server.service,'draft').mockResolvedValueOnce({reply:'Kept',drafts:[{key:'keep',title:'Kept draft',description:'Survives reload',status:'backlog',dependsOn:[],dependsOnDrafts:[]}]} as never);submit('#ai-composer');
    await wait(()=>expect(window.document.querySelector('[data-ai-draft="keep"]')).not.toBeNull());edit('[data-ai-draft="keep"] [data-field="priority"]','3');
    const saved=window.localStorage.getItem(`aiws.ai-workspace.${server.service.snapshot().projects[0]!.id}`)!;expect(JSON.parse(saved)).toMatchObject({drafts:[{key:'keep',edited:['priority'],values:{title:'Kept draft',priority:3}}]});
    await closeWindow(window, pageIdle);await mountRenderer({[`aiws.ai-workspace.${server.service.snapshot().projects[0]!.id}`]:saved,'aiws.project':server.service.snapshot().projects[0]!.id});
    await wait(()=>expect(element('#ai-create-task').hidden).toBe(false));click('#ai-create-task');expect(element<HTMLSelectElement>('[data-ai-draft="keep"] [data-field="priority"]').value).toBe('3');expect(element('#ai-chat-log').textContent).toContain('Kept');expect(server.service.snapshot().tasks).toHaveLength(0);
  });
  it('preserves the mounted conversation and composer across SSE while rendering real provider command/file messages', async () => {
    await createProject();const project=server.service.snapshot().projects[0]!;
    const output=[{type:'item.started',item:{id:'cmd1',type:'command_execution',command:'npm run build',status:'in_progress'}},{type:'item.completed',item:{id:'cmd1',type:'command_execution',command:'npm run build',aggregated_output:'Build passed',exit_code:0,status:'completed'}},{type:'item.completed',item:{id:'file1',type:'file_change',changes:[{path:'src/example.ts',kind:'add'}]}},{type:'item.completed',item:{id:'msg1',type:'agent_message',text:'**Ready** for review.'}}];
    const task=server.service.createTask({projectId:project.id,title:'Rich session',provider:'command',terminalMode:'stream',command:{executable:process.execPath,args:['-e','console.log('+JSON.stringify(output.map(value=>JSON.stringify(value)).join('\n'))+')']}});
    await wait(()=>expect(window.document.querySelector('.task-card')).not.toBeNull());click('.task-card');click('#detail-tab-console');await consoleMounted();const root=element('[data-aiws-conversation]');const composer=element<HTMLTextAreaElement>('#task-message-input');composer.value='Keep my draft';server.service.startTask(server.service.snapshot().tasks[0]!.id);
    await wait(()=>expect(element('.cv-timeline').textContent).toContain('npm run build'));await wait(()=>expect(server.service.snapshot().runs[0]?.status).toBe('completed'));
    expect(element('[data-aiws-conversation]')).toBe(root);expect(element('#task-message-input')).toBe(composer);expect(composer.value).toBe('Keep my draft');expect(window.document.querySelectorAll('.cv-tool')).toHaveLength(1);expect(element('.cv-files').textContent).toContain('src/example.ts');expect(element('.cv-markdown strong').textContent).toBe('Ready');
    await wait(()=>expect(element('#task-message-form [type=submit]').textContent).toBe('Geçmişle yeni oturum'));expect(composer.disabled).toBe(false);expect(element('#task-message-form [type=submit]').getAttribute('title')).toContain('token');expect(server.service.snapshot().messages.filter(message=>message.text==='Keep my draft')).toHaveLength(0);expect(element('[data-aiws-conversation]')).toBe(root);expect(composer.value).toBe('Keep my draft');
  });


  it('turns the composer button into Resume for a finished session and drops the header session buttons', async () => {
    await createProject();const project=server.service.snapshot().projects[0]!;
    const source=server.service.createTask({projectId:project.id,title:'Resume source',description:'Original objective',provider:'codex'});
    const at=new Date().toISOString();server.service.store.state.runs.push({id:'resume-old',taskId:source.id,provider:'codex',status:'completed',startedAt:at,finishedAt:at,exitCode:0,executionMode:'native',continuation:0,pendingCommands:[]});server.service.task(source.id).currentRunId='resume-old';server.service.task(source.id).status='done';
    await wait(()=>expect(window.document.querySelector(`[data-open-task="${source.id}"]`)).not.toBeNull());click(`[data-open-task="${source.id}"]`);click('#detail-tab-console');
    await wait(()=>expect(element('#task-message-form [type=submit]').textContent).toBe('Devam ettir'));
    expect(element<HTMLTextAreaElement>('#task-message-input').required).toBe(false);
    expect(window.document.querySelector('[data-action="transfer-session"],[data-action="resume-session"]')).toBeNull();
  });

  it('ignores a stale server search after a newer query and keeps local task ID selection explicit', async () => {
    await createProject();const project=server.service.snapshot().projects[0]!;const oldTask=server.service.createTask({projectId:project.id,title:'Old blocker'}),newTask=server.service.createTask({projectId:project.id,title:'Newest blocker'});await wait(()=>expect(window.document.querySelectorAll('.task-card')).toHaveLength(2));
    const original=server.service.searchTasks.bind(server.service);let finishOld!:()=>void;const search=vi.spyOn(server.service,'searchTasks').mockImplementation(async request=>{if(request.q==='Old'){await new Promise<void>(resolve=>finishOld=resolve);}return original(request);});click('#create-task');
    input('#blocked-by-search','Old');element('#blocked-by-search').dispatchEvent(new window.Event('input',{bubbles:true}) as unknown as Event);await wait(()=>expect(search).toHaveBeenCalledTimes(1));
    input('#blocked-by-search',newTask.id);element('#blocked-by-search').dispatchEvent(new window.Event('input',{bubbles:true}) as unknown as Event);await wait(()=>expect(element('#blocked-by-results').textContent).toContain('Newest blocker'));finishOld();await new Promise(resolve=>setTimeout(resolve,50));expect(element('#blocked-by-results').textContent).not.toContain('Old blocker');
    // Results show the short task key instead of the full id, which stays available as a tooltip.
    expect(element('#blocked-by-results .dependency-reference').textContent).toBe(`AIWS-${newTask.id.replace(/^task_/,'').slice(0,6).toUpperCase()}`);expect(element('#blocked-by-results .dependency-reference').getAttribute('title')).toBe(newTask.id);
    click('[data-dependency-result="0"]');expect(element<HTMLInputElement>('input[name="dependencyRefs"]').value).toBe(newTask.id);expect(server.service.snapshot().tasks).toHaveLength(2);expect(server.service.task(oldTask.id).status).toBe('backlog');
  });

  it('creates a project and task, edits them, switches views, and persists state', async () => {
    await createProject(); await createTask();
    expect(element('#task-panel').hidden).toBe(false);
    expect(element('#task-panel h2').textContent).toBe('Implement renderer flow');
    click('[data-detail-tab="info"]'); commit('#info-title', 'Updated task');
    await wait(() => expect(element('.task-card h3').textContent).toBe('Updated task'));
    click('#list-view'); expect(element('.task-list').textContent).toContain('Updated task');
    click('#board-view'); expect(element('.task-card').textContent).toContain('Updated task');
    expect(server.service.snapshot().projects[0]?.name).toBe('Renderer QA');
    await wait(() => expect(server.service.snapshot().tasks[0]?.title).toBe('Updated task'));
    click('#project-tab-settings'); input('#settings-field-description', 'Project settings edited in UI'); submit('#project-settings-form');
    await wait(() => expect(server.service.snapshot().projects[0]?.description).toBe('Project settings edited in UI'));
    await wait(() => expect(element('#project-settings-save-state').textContent).toBe('Tüm değişiklikler kaydedildi'));
    expect(element<HTMLTextAreaElement>('#settings-field-description').value).toBe('Project settings edited in UI');
  });
  it('uses the top bar as the only header and puts the project tabs, including settings, into it', async () => {
    for(const selector of ['#project-title','#project-description','#source-badge','.project-heading','#project-settings'])expect(window.document.querySelector(selector)).toBeNull();
    expect(element('#page-summary').hidden).toBe(false);expect(element('#page-summary').textContent).toContain('Projelerini oluştur');
    await createProject();
    expect(element('#project-view-tabs').closest('.topbar')).not.toBeNull();expect(element('#create-task').closest('.topbar')).not.toBeNull();
    expect(element('#page-summary').hidden).toBe(true);expect(element('.topbar').textContent).not.toContain('Yerel proje');
    expect(element('#breadcrumb').hidden).toBe(true);expect(element('.topbar').textContent).not.toContain('Çalışma alanı');
    const tabs=[...window.document.querySelectorAll('#project-view-tabs [role="tab"]')].filter(tab=>!tab.closest('[hidden]'));
    expect(tabs.map(tab=>tab.textContent)).toEqual(['Pano','Terminal','Zamanlanmış görevler','Oturumlar','Proje ayarları']);
    expect(tabs.map(tab=>tab.getAttribute('aria-selected'))).toEqual(['true','false','false','false','false']);
    element('#project-tab-board').focus();element('#project-view-tabs').dispatchEvent(new window.KeyboardEvent('keydown',{key:'End',bubbles:true}) as unknown as Event);
    expect(element('#project-tab-settings').getAttribute('aria-selected')).toBe('true');expect(element('#project-tab-settings').tabIndex).toBe(0);expect(element('#project-tab-board').tabIndex).toBe(-1);
    expect(element('#modal').hasAttribute('open')).toBe(false);expect(element('#board').querySelector('#project-settings-form')).not.toBeNull();
    expect(element('#board-toolbar').hidden).toBe(true);expect(element('#create-task').hidden).toBe(false);
    click('#overview-nav');expect(element('#breadcrumb-project').textContent).toBe('Tüm projeler');expect(element('#breadcrumb').hidden).toBe(false);expect(element('#page-summary').hidden).toBe(true);expect(element('#project-view-tabs').hidden).toBe(false);expect(element('#overview-tab-board').getAttribute('aria-selected')).toBe('true');expect(element('#project-tab-board').hidden).toBe(true);
    click('#workflows-nav');expect(element('#breadcrumb-project').textContent).toBe('İş akışları');expect(element('#page-summary').textContent).toContain('Agentları sırayla çalıştır');
    click('#agents-nav');expect(element('#breadcrumb-project').textContent).toBe('Agentlar');expect(element('#page-summary').hidden).toBe(false);
  });
  it('shows board view controls only on task board pages across navigation and rerenders', async () => {
    expect(element('#board-toolbar').hidden).toBe(true);
    await createProject();
    const project=server.service.snapshot().projects[0]!;
    const assertToolbar=(visible:boolean)=>{
      expect(element('#board-toolbar').hidden).toBe(!visible);
      for(const id of ['board-view','list-view','timeline-view'])expect(Boolean(element('#'+id).closest('[hidden]'))).toBe(!visible);
    };
    assertToolbar(true);
    for(const tab of ['terminal','schedules','sessions','settings']){
      click('#project-tab-'+tab);assertToolbar(false);
      window.eval('render()');assertToolbar(false);
      click('#project-tab-board');assertToolbar(true);
    }
    click('#list-view');
    for(const nav of ['dashboard-nav','workflows-nav','agents-nav','skills-nav','settings-button']){
      click('#'+nav);assertToolbar(false);
      window.eval('render()');assertToolbar(false);
      click('[data-project="'+project.id+'"]');assertToolbar(true);
      expect(element('#list-view').getAttribute('aria-pressed')).toBe('true');
    }
    click('#overview-nav');assertToolbar(true);
    // The list tab swaps the overview lanes for the task list on the all-projects page.
    expect(element('#board').classList.contains('overview-board')).toBe(false);
    click('#board-view');expect(element('#board').classList.contains('overview-board')).toBe(true);
    click('#list-view');expect(element('#board').classList.contains('overview-board')).toBe(false);
  });
  it('shows PR settings globally and per project with PR enabled by default', async () => {
    click('#settings-button');click('#settings-tab-git');
    expect(element<HTMLSelectElement>('#field-taskMergeMode').value).toBe('pull-request');
    expect(element('label[for="field-taskMergeMode"]').textContent).toContain('Pull request (PR)');
    input('#field-taskMergeMode','branch');submit('#settings-form');
    await wait(()=>expect(server.service.snapshot().settings.taskMergeMode).toBe('branch'));
    await createProject();click('#project-tab-settings');click('#settings-tab-git');
    const select=element<HTMLSelectElement>('#field-taskMergeMode');
    expect(select.value).toBe('');
    expect(select.selectedOptions[0]?.textContent).toContain('Genel ayarı kullan · Doğrudan branch merge');
    input('#field-taskMergeMode','pull-request');submit('#project-settings-form');
    await wait(()=>expect(server.service.snapshot().projects[0]?.taskMergeMode).toBe('pull-request'));
    await wait(()=>expect(element('#project-settings-save-state').textContent).toBe('Tüm değişiklikler kaydedildi'));
    input('#field-taskMergeMode','');submit('#project-settings-form');
    await wait(()=>expect(server.service.snapshot().projects[0]?.taskMergeMode).toBeNull());
  });
  it('edits project settings on a tabbed page, saves through the API and keeps drafts across server pushes', async () => {
    await createProject();const project=server.service.snapshot().projects[0]!;
    window.localStorage.removeItem('aiws.project-settings-section');click('#project-tab-settings');
    const sections=[...window.document.querySelectorAll('#project-settings-tabs [role="tab"]')];
    expect(sections.map(tab=>tab.id)).toEqual(['settings-tab-general','settings-tab-providers','settings-tab-git','settings-tab-execution','settings-tab-tracking','settings-tab-danger']);

    expect(element('#settings-panel-general').hidden).toBe(false);expect(element('#settings-panel-git').hidden).toBe(true);
    expect(element('#settings-panel-general').getAttribute('aria-labelledby')).toBe('settings-tab-general');
    element('#settings-tab-general').focus();element('#project-settings-tabs').dispatchEvent(new window.KeyboardEvent('keydown',{key:'ArrowDown',bubbles:true}) as unknown as Event);element('#project-settings-tabs').dispatchEvent(new window.KeyboardEvent('keydown',{key:'ArrowDown',bubbles:true}) as unknown as Event);
    expect(element('#settings-tab-git').getAttribute('aria-selected')).toBe('true');expect(window.document.activeElement?.id).toBe('settings-tab-git');expect(element('#settings-panel-git').hidden).toBe(false);expect(element('#settings-panel-general').hidden).toBe(true);
    expect(element('#settings-panel-git').querySelector('input[name="projectAutoMerge"]')).not.toBeNull();expect(element('#settings-panel-git').querySelector('#settings-subpanel-project-git-code-host-github #settings-detect-repository')).not.toBeNull();expect([...element('#settings-panel-git').querySelectorAll('[data-settings-subtab]')].map(tab=>tab.textContent)).toEqual(['Branch ve birleştirme','Worktree','GitHub']);expect(element('#settings-panel-danger').querySelector('[data-action="delete-project"]')).not.toBeNull();
    input('#field-taskMergeMode','pull-request');
    const reviewSlot=element<HTMLSelectElement>('#settings-field-reviewSlot');expect(reviewSlot.value).toBe('');expect(reviewSlot.options[0]!.textContent).toBe('Genel ayarı kullan · Korunur');input('#settings-field-reviewSlot','release');
    click('#settings-tab-general');
    const description=element<HTMLTextAreaElement>('#settings-field-description'),name=element<HTMLInputElement>('#settings-field-name');expect(name.value).toBe('Renderer QA');
    description.value='Draft description in progress';description.dispatchEvent(new window.Event('input',{bubbles:true}) as unknown as Event);
    expect(element('#project-settings-save-state').textContent).toBe('Kaydedilmemiş değişiklikler');
    server.service.updateProject(project.id,{name:'Renamed elsewhere'});
    await wait(()=>expect(element('#breadcrumb-project').textContent).toBe('Renamed elsewhere'));
    await new Promise(resolve=>setTimeout(resolve,50));
    expect(element<HTMLTextAreaElement>('#settings-field-description')).toBe(description);expect(description.value).toBe('Draft description in progress');expect(name.value).toBe('Renderer QA');expect(element('#project-settings-save-state').textContent).toBe('Kaydedilmemiş değişiklikler');
    name.value='Saved from settings page';submit('#project-settings-form');
    await wait(()=>expect(server.service.snapshot().projects[0]).toMatchObject({name:'Saved from settings page',description:'Draft description in progress',taskMergeMode:'pull-request',reviewSlot:'release'}));
    await wait(()=>expect(element('#project-settings-save-state').textContent).toBe('Tüm değişiklikler kaydedildi'));
    expect(element('#breadcrumb-project').textContent).toBe('Saved from settings page');expect(element<HTMLInputElement>('#settings-field-name')).not.toBe(name);expect(element<HTMLInputElement>('#settings-field-name').value).toBe('Saved from settings page');expect(element('#settings-panel-general').hidden).toBe(false);
    server.service.updateProject(project.id,{description:'Clean form follows the server'});
    await wait(()=>expect(element<HTMLTextAreaElement>('#settings-field-description').value).toBe('Clean form follows the server'));
    // happy-dom reports the option before a selected last option as the value, so the rendered choice is read from the markup.
    expect(element('#settings-field-reviewSlot option[selected]').getAttribute('value')).toBe('release');
    element<HTMLInputElement>('#settings-field-name').value='';submit('#project-settings-form');
    expect(window.document.activeElement?.id).toBe('settings-field-name');expect(server.service.snapshot().projects[0]?.name).toBe('Saved from settings page');
    // Choosing the global setting again removes the project's own choice.
    element<HTMLInputElement>('#settings-field-name').value='Saved from settings page';input('#settings-field-reviewSlot','');submit('#project-settings-form');
    await wait(()=>expect(server.service.snapshot().projects[0]!.reviewSlot).toBeUndefined());
    // With sign-in, the limit of the project's team shows next to the project's own limit. A focused field keeps the page as it is, so focus leaves it first.
    expect(element('#settings-field-projectMaxConcurrent').getAttribute('max')).toBe('50');expect(window.document.querySelector('[data-project-team-limit]')).toBeNull();
    const blur=()=>(window.document.activeElement as HTMLElement|null)?.blur();
    try {
      blur();server.service.projectTeam=()=>({ id:'team_eng', name:'Engineering', maxConcurrent:3 });server.service.teamsChanged();
      await wait(()=>expect(element('[data-project-team-limit]').textContent).toBe('Engineering ekibinin sınırı da geçerli: ekibin projeleri aynı anda en fazla 3 agent çalıştırır.'));
      blur();server.service.projectTeam=()=>({ id:'team_eng', name:'Engineering' });server.service.teamsChanged();
      await wait(()=>expect(element('[data-project-team-limit]').textContent).toBe('Engineering ekibinin agent sınırı yok.'));
    } finally { server.service.projectTeam=()=>undefined; }
  });
  it('keeps card titles and descriptions selectable without opening the task, and Alt+drag selects instead of moving', async () => {
    await createProject();await createTask('Copy this task title');click('#close-panel');
    const card=element('.task-card');expect(card.getAttribute('draggable')).toBe('true');expect(card.getAttribute('role')).toBe('button');
    expect(element('.task-drag-handle').hasAttribute('draggable')).toBe(false);
    element('.task-card h3').dispatchEvent(new window.PointerEvent('pointerdown',{bubbles:true,altKey:true}) as unknown as Event);expect(card.getAttribute('draggable')).toBe('false');
    window.document.dispatchEvent(new window.PointerEvent('pointerup',{bubbles:true}) as unknown as Event);expect(card.getAttribute('draggable')).toBe('true');
    const style=window.document.createElement('style');style.textContent=await uiStyleSource();window.document.head.append(style);
    for(const selector of ['.task-card h3','.card-description','#breadcrumb-project']){
      const text=element(selector),range=window.document.createRange();range.selectNodeContents(text);
      const selection=window.getSelection()!;selection.removeAllRanges();selection.addRange(range);
      expect(selection.toString()).toBe(text.textContent);
      expect(window.getComputedStyle(text).getPropertyValue('user-select')).toBe(selector==='#breadcrumb-project'?'text':'none');
      const clickEvent=new window.MouseEvent('click',{bubbles:true,cancelable:true,detail:1});
      text.dispatchEvent(clickEvent as unknown as Event);
      expect(element('#task-panel').hidden).toBe(true);
      if(selector!== '#breadcrumb-project')expect(clickEvent.defaultPrevented).toBe(true);
    }
    window.getSelection()!.removeAllRanges();click('.task-card');expect(element('#task-panel').hidden).toBe(false);
  });

  it('selects a range, drags selected tasks together, and preserves an unselected task', async () => {
    await createProject();const projectId=server.service.snapshot().projects[0]!.id;
    const items=['First','Second','Third'].map(title=>server.service.createTask({projectId,title}));
    await wait(()=>expect(window.document.querySelectorAll('.task-card')).toHaveLength(3));
    expect(window.document.querySelector('#toggle-task-selection')).toBeNull();expect(window.document.querySelector('#select-visible-tasks')).toBeNull();
    selectTask(items[0]!.id);
    element(`[data-open-task="${items[1]!.id}"]`).dispatchEvent(new window.MouseEvent('click',{bubbles:true,shiftKey:true}) as unknown as Event);
    expect(element('#task-selection-count').textContent).toBe('2 görev seçili');expect(element('#task-panel').hidden).toBe(true);
    const drag=new window.Event('dragstart',{bubbles:true});const transfer={setData:vi.fn(),effectAllowed:''};Object.defineProperty(drag,'dataTransfer',{value:transfer});
    element(`[data-open-task="${items[0]!.id}"] [data-task-drag]`).dispatchEvent(drag as unknown as Event);
    expect(transfer.setData).toHaveBeenCalledWith('text/plain',`${items[0]!.id}\n${items[1]!.id}`);
    element('[data-drop-status="review"]').dispatchEvent(new window.Event('drop',{bubbles:true,cancelable:true}) as unknown as Event);
    await wait(()=>expect(items.slice(0,2).map(item=>server.service.task(item.id).status)).toEqual(['review','review']));
    expect(server.service.task(items[2]!.id).status).toBe('backlog');
    await wait(()=>expect(element('#task-selection-count').textContent).toBe('0 görev seçili'));
  });

  const dragEvent=(type:string,target:Element):Event=>{const event=new window.Event(type,{bubbles:true,cancelable:true});Object.defineProperty(event,'dataTransfer',{value:{setData:vi.fn(),effectAllowed:'',dropEffect:''}});target.dispatchEvent(event as unknown as Event);return event as unknown as Event;};
  it('drags a ready card back to the backlog column', async () => {
    // With the system on, the ready queue could start the task before it is dragged.
    server.service.updateSettings({ systemEnabled: false });
    await createProject();const projectId=server.service.snapshot().projects[0]!.id;
    const item=server.service.createTask({projectId,title:'Back to backlog',status:'ready'});
    await wait(()=>expect(window.document.querySelector(`[data-drop-status="ready"] [data-open-task="${item.id}"]`)).not.toBeNull());
    dragEvent('dragstart',element(`[data-open-task="${item.id}"]`));dragEvent('dragover',element('[data-drop-status="backlog"]'));dragEvent('drop',element('[data-drop-status="backlog"]'));
    await wait(()=>expect(server.service.snapshot().tasks.find(task=>task.id===item.id)?.status).toBe('backlog'));
  });

  it('pins projects across workspaces and reorders pinned projects up and down', async () => {
    await createProject();const alpha=server.service.snapshot().projects[0]!;
    const betaDir=join(directory,'beta-project'),gammaDir=join(directory,'gamma-project');await mkdir(betaDir);await mkdir(gammaDir);
    const beta=server.service.createProject({name:'Beta project',repositoryPath:betaDir});
    const gamma=server.service.createProject({name:'Gamma project',repositoryPath:gammaDir});
    const personal=server.service.workspaces.create({name:'Kişisel'});
    server.service.workspaces.moveProjects(personal.id,{projectIds:[gamma.id]});
    const pinnedIds=()=>[...window.document.querySelectorAll('#project-pinned-list [data-project]')].map(item=>item.getAttribute('data-project'));
    const sidebarProjects=()=>[...window.document.querySelectorAll('#project-list [data-project]')].map(item=>item.getAttribute('data-project'));
    const openContextMenu=(id:string)=>element(`#project-list [data-project="${id}"]`).dispatchEvent(new window.MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:20,clientY:20}) as unknown as Event);
    const menuItem=(label:string)=>[...window.document.querySelectorAll<HTMLButtonElement>('.file-context-menu button')].find(button=>button.querySelector('.file-context-menu-label')?.textContent===label)!;
    await wait(()=>expect(sidebarProjects()).toEqual([alpha.id,beta.id]));

    // Pin two projects from the default workspace: they appear once at the top in pinned order.
    openContextMenu(beta.id);menuItem('Sabitle').click();
    openContextMenu(alpha.id);menuItem('Sabitle').click();
    expect(pinnedIds()).toEqual([beta.id,alpha.id]);
    expect(sidebarProjects()).toEqual([beta.id,alpha.id]);
    expect(element('#project-list').firstElementChild?.id).toBe('project-pinned-list');

    // Switch to another workspace: pinned projects stay at the top alongside that workspace's own projects.
    click('#workspace-switcher');menuItem('Kişisel').click();
    await wait(()=>expect(element('#workspace-switcher').textContent).toBe('Kişisel'));
    expect(pinnedIds()).toEqual([beta.id,alpha.id]);
    expect(sidebarProjects()).toEqual([beta.id,alpha.id,gamma.id]);

    // Clicking a pinned project from another workspace opens it without leaving the current workspace.
    click(`#project-pinned-list [data-project="${alpha.id}"]`);
    await wait(()=>expect(element('#breadcrumb-project').textContent).toBe(alpha.name));
    expect(element('#workspace-switcher').textContent).toBe('Kişisel');

    // Pin a third project and reorder pinned projects up/down via inline buttons, context menu and drag-and-drop.
    openContextMenu(gamma.id);menuItem('Sabitle').click();
    expect(pinnedIds()).toEqual([beta.id,alpha.id,gamma.id]);
    click(`[data-pin-move="${gamma.id}"][data-pin-dir="up"]`);
    expect(pinnedIds()).toEqual([beta.id,gamma.id,alpha.id]);
    openContextMenu(beta.id);expect(menuItem('Yukarı taşı').disabled).toBe(true);menuItem('Aşağı taşı').click();
    expect(pinnedIds()).toEqual([gamma.id,beta.id,alpha.id]);
    dragEvent('dragstart',element(`#project-pinned-list [data-project="${alpha.id}"]`));
    element(`#project-pinned-list [data-project="${gamma.id}"]`).dispatchEvent(Object.assign(new window.Event('drop',{bubbles:true,cancelable:true}),{clientY:-100}) as unknown as Event);
    dragEvent('dragend',element('#project-list'));
    expect(pinnedIds()).toEqual([alpha.id,gamma.id,beta.id]);
    expect(server.service.snapshot().projects.map(item=>item.id)).toEqual([alpha.id,beta.id,gamma.id]);

    // Pinned order and workspace stay intact across a reload.
    await remountRenderer({'aiws.workspace':JSON.stringify(personal.id),'aiws.project':alpha.id,'aiws.project-pins':JSON.stringify([alpha.id,gamma.id,beta.id])});
    await wait(()=>expect(pinnedIds()).toEqual([alpha.id,gamma.id,beta.id]));
    expect(element('#workspace-switcher').textContent).toBe('Kişisel');
    expect(element('#breadcrumb-project').textContent).toBe(alpha.name);

    // Unpinning returns the project to its workspace list (or removes it from another workspace's sidebar).
    openContextMenu(beta.id);menuItem('Sabitlemeyi kaldır').click();
    expect(pinnedIds()).toEqual([alpha.id,gamma.id]);
    expect(sidebarProjects()).toEqual([alpha.id,gamma.id]);
  });

  it('archives sidebar projects by dragging them under the collapsible archive without touching the project', async () => {
    await createProject();const first=server.service.snapshot().projects[0]!;const other=join(directory,'archived-project');await mkdir(other);const second=server.service.createProject({name:'Archived project',repositoryPath:other});
    await wait(()=>expect(window.document.querySelector(`[data-project="${second.id}"]`)).not.toBeNull());
    expect(element('#project-archive-toggle').getAttribute('aria-expanded')).toBe('false');expect(element('#project-archive-list').hidden).toBe(true);
    dragEvent('dragstart',element(`[data-project="${second.id}"]`));dragEvent('dragover',element('#project-archive-toggle'));expect(element('#project-archive-toggle').classList.contains('drop-into')).toBe(true);dragEvent('drop',element('#project-archive-toggle'));dragEvent('dragend',element('#project-list'));
    expect(window.document.querySelector(`#project-archive-list [data-project="${second.id}"]`)).not.toBeNull();expect(element('#project-archive-toggle .nav-count').textContent).toBe('1');expect(window.localStorage.getItem('aiws.project-archive')).toBe(JSON.stringify([second.id]));
    expect(server.service.snapshot().projects.find(item=>item.id===second.id)).toEqual(second);
    click('#project-archive-toggle');expect(element('#project-archive-toggle').getAttribute('aria-expanded')).toBe('true');expect(element('#project-archive-list').hidden).toBe(false);
    dragEvent('dragstart',element(`[data-project="${second.id}"]`));element(`[data-project="${first.id}"]`).dispatchEvent(Object.assign(new window.Event('drop',{bubbles:true,cancelable:true}),{clientY:-100}) as unknown as Event);
    await wait(()=>expect(server.service.snapshot().projects.map(item=>item.id)).toEqual([second.id,first.id]));expect(window.document.querySelector(`#project-archive-list [data-project="${second.id}"]`)).toBeNull();
    element(`[data-project="${first.id}"]`).dispatchEvent(new window.MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:20,clientY:20}) as unknown as Event);
    [...window.document.querySelectorAll<HTMLButtonElement>('.file-context-menu button')].find(button=>button.textContent==='Arşive taşı')!.click();
    expect(window.document.querySelector(`#project-archive-list [data-project="${first.id}"]`)).not.toBeNull();
  });

  it('shows the open workspace in the sidebar and All projects, switches and moves projects, and remembers the workspace per window', async () => {
    await createProject();const work=server.service.snapshot().projects[0]!;const folder=join(directory,'personal-blog');await mkdir(folder);
    const blog=server.service.createProject({name:'Personal blog',repositoryPath:folder}),personal=server.service.workspaces.create({name:'Kişisel'});
    server.service.workspaces.moveProjects(personal.id,{projectIds:[blog.id]});
    server.service.createTask({projectId:work.id,title:'Work task'});server.service.createTask({projectId:blog.id,title:'Blog task'});
    const sidebarProjects=()=>[...window.document.querySelectorAll('#project-list [data-project]')].map(item=>item.getAttribute('data-project'));
    const menuLabels=()=>[...window.document.querySelectorAll('.file-context-menu button')].map(button=>button.querySelector('.file-context-menu-label')?.textContent);
    const menuItem=(label:string)=>[...window.document.querySelectorAll<HTMLButtonElement>('.file-context-menu button')].find(button=>button.querySelector('.file-context-menu-label')?.textContent===label)!;
    const step=(key:string)=>window.document.body.dispatchEvent(new window.KeyboardEvent('keydown',{key,ctrlKey:true,altKey:true,bubbles:true,cancelable:true}) as unknown as Event);
    await wait(()=>expect(sidebarProjects()).toEqual([work.id]));expect(element('#workspace-switcher').textContent).toBe('Varsayılan');
    // All projects shows the open workspace's projects and tasks only.
    click('#overview-nav');await wait(()=>expect(element('#board').textContent).toContain('Work task'));
    expect(window.document.querySelectorAll('[data-lane]')).toHaveLength(1);expect(element('#board').textContent).not.toContain('Blog task');
    // The switcher lists the workspaces with their project counts and opens one; the choice is kept for the window and the device.
    click('#workspace-switcher');expect(menuLabels()).toEqual(['Varsayılan','Kişisel','Yeni çalışma alanı…','Yeniden adlandır…']);
    expect(window.document.querySelector('.file-context-menu [aria-checked="true"]')?.textContent).toBe('Varsayılan1');
    menuItem('Kişisel').click();
    await wait(()=>expect(sidebarProjects()).toEqual([blog.id]));expect(element('#workspace-switcher').textContent).toBe('Kişisel');
    expect(element('[data-lane]').getAttribute('data-lane')).toBe(blog.id);expect(element('#board').textContent).toContain('Blog task');expect(element('#board').textContent).not.toContain('Work task');
    // Live sessions list the open workspace's sessions and those outside every project.
    window.eval(`liveSessions.items=[{provider:'codex',sessionId:'a',projectId:'${work.id}'},{provider:'codex',sessionId:'b',projectId:'${blog.id}'},{provider:'codex',sessionId:'c',projectId:null}]`);
    expect(window.eval('workspaceExternalSessions().map(item=>item.sessionId)')).toEqual(['b','c']);window.eval('liveSessions.items=[]');
    // The dashboard sums up the open workspace's projects only.
    click('#dashboard-nav');await wait(()=>expect(window.document.querySelectorAll('.dashboard-table tbody tr')).toHaveLength(1));
    expect(element(`.dashboard-projects [data-project="${blog.id}"]`)).not.toBeNull();expect(element('.dashboard-distribution').textContent).toContain('1');click('#overview-nav');
    expect(window.sessionStorage.getItem('aiws.workspace')).toBe(JSON.stringify(personal.id));expect(window.localStorage.getItem('aiws.workspace')).toBe(JSON.stringify(personal.id));
    // Ctrl+Alt+arrows step through the workspaces, wrapping around.
    step('ArrowRight');await wait(()=>expect(element('#workspace-switcher').textContent).toBe('Varsayılan'));expect(sidebarProjects()).toEqual([work.id]);
    step('ArrowLeft');await wait(()=>expect(element('#workspace-switcher').textContent).toBe('Kişisel'));
    // After a reload the remembered workspace wins over the project another window opened last on this device.
    await remountRenderer({'aiws.workspace':JSON.stringify(personal.id),'aiws.project':work.id});
    await wait(()=>expect(element('#workspace-switcher').textContent).toBe('Kişisel'));expect(sidebarProjects()).toEqual([blog.id]);expect(element('#breadcrumb-project').textContent).toBe('Personal blog');
    // A project moved to another workspace leaves the list like a window sent to another desktop.
    element(`[data-project="${blog.id}"]`).dispatchEvent(new window.MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:20,clientY:20}) as unknown as Event);
    [...window.document.querySelectorAll<HTMLButtonElement>('.file-context-menu button')].find(button=>button.textContent==='Çalışma alanına taşı…')!.click();
    expect(menuLabels()).toEqual(['Varsayılan','Kişisel','Yeni çalışma alanı…']);expect(menuItem('Kişisel').disabled).toBe(true);
    menuItem('Varsayılan').click();
    await wait(()=>expect(server.service.project(blog.id).workspaceId).toBeUndefined());
    await wait(()=>expect(element('#board').textContent).toContain('Kişisel çalışma alanında henüz proje yok.'));expect(sidebarProjects()).toEqual([]);
    // Deleting a workspace returns its projects to the default one; nothing is lost.
    server.service.workspaces.moveProjects(personal.id,{projectIds:[blog.id]});await wait(()=>expect(sidebarProjects()).toEqual([blog.id]));
    click('#workspace-switcher');menuItem('Çalışma alanını sil…').click();await confirmDialog();
    await wait(()=>expect(element('#workspace-switcher').textContent).toBe('Varsayılan'));
    expect(server.service.workspaces.list().map(item=>item.id)).not.toContain(personal.id);expect(sidebarProjects()).toEqual([work.id,blog.id]);
    // A new workspace made from the switcher opens at once, empty.
    click('#workspace-switcher');menuItem('Yeni çalışma alanı…').click();await wait(()=>expect(element('#modal').hasAttribute('open')).toBe(true));
    input('#field-workspace-name','İş');submit('#modal form');
    await wait(()=>expect(element('#workspace-switcher').textContent).toBe('İş'));expect(sidebarProjects()).toEqual([]);
    expect(server.service.workspaces.list().map(item=>item.name)).toEqual(['Default','İş']);
  });

  it('links blockers only with Ctrl+drag and moves status only with a plain drag', async () => {
    await createProject();const projectId=server.service.snapshot().projects[0]!.id;
    const blocker=server.service.createTask({projectId,title:'Drop target'});const child=server.service.createTask({projectId,title:'Dragged task'});
    await wait(()=>expect(window.document.querySelectorAll('.task-card')).toHaveLength(2));
    const transfer={setData:vi.fn(),effectAllowed:'',dropEffect:''};
    const fire=(type:string,target:Element,ctrlKey=false)=>{const event=new window.Event(type,{bubbles:true,cancelable:true});Object.defineProperty(event,'dataTransfer',{value:transfer});Object.defineProperty(event,'ctrlKey',{value:ctrlKey});target.dispatchEvent(event as unknown as Event);return event;};
    const target=element(`[data-open-task="${blocker.id}"]`);
    fire('dragstart',element(`[data-open-task="${child.id}"]`));expect(transfer.effectAllowed).toBe('move');
    expect(fire('dragover',target).defaultPrevented).toBe(false);expect(target.classList.contains('blocker-drop-target')).toBe(false);
    expect(fire('dragover',element('[data-drop-status="review"]')).defaultPrevented).toBe(true);expect(element('[data-drop-status="review"]').classList.contains('drag-over')).toBe(true);
    fire('dragend',element(`[data-open-task="${child.id}"]`));
    fire('dragstart',element(`[data-open-task="${child.id}"]`),true);expect(transfer.effectAllowed).toBe('link');
    expect(fire('dragover',element('[data-drop-status="review"]')).defaultPrevented).toBe(false);expect(window.document.querySelector('.drag-over')).toBeNull();
    expect(fire('dragover',target).defaultPrevented).toBe(true);expect(transfer.dropEffect).toBe('link');
    expect(target.classList.contains('blocker-drop-target')).toBe(true);expect(target.dataset.blockerLabel).toBe('Bunun bitmesini bekle');
    fire('drop',target);await wait(()=>expect(server.service.task(child.id).dependsOn).toEqual([blocker.id]));
    expect(server.service.task(child.id).status).toBe(server.service.task(blocker.id).status);
  });

  it('shares refresh bursts and keeps a subsequent read for writes during a request', async () => {
    await createProject();
    const transport=window.fetch;let reads=0,release:(()=>void)|undefined;
    const spy=vi.spyOn(window,'fetch').mockImplementation((async(path:string|URL|Request,init?:RequestInit)=>{
      const response=await transport(path as never,init as never);
      if(String(path).startsWith('/api/state')&&++reads===1)await new Promise<void>(resolve=>release=resolve);
      return response;
    }) as never);
    const burst=()=>window.eval('Promise.all(Array.from({length:50},()=>refresh()))') as Promise<void>;
    try{
      const first=burst();await wait(()=>expect(release).toBeDefined());
      const second=burst();expect(reads).toBe(1);
      release!();await Promise.all([first,second]);
      expect(reads).toBe(2);
    }finally{release?.();spy.mockRestore();}
  });
  it('forgets revoked project records and journal on reconnect before old reads can return, preserving an accessible draft', async () => {
    await createProject();
    await writeFile(join(directory,'keep.txt'),'keep');
    installMonacoStub();
    await window.eval('createProjectEditor(project()).open("keep.txt")');
    window.eval('monacoStub.editor.model.setValue("unsaved draft");streamController.abort();streamLive=true');
    const visible=server.service.publicState(false),allowed=visible.projects[0]!.id;
    const snapshot={...visible,access:{roles:{[allowed]:'member'},actions:{view:'viewer',terminal:'member'}}};
    const reads:string[]=[],transport=window.fetch;
    let release:(()=>void)|undefined;
    const spy=vi.spyOn(window,'fetch').mockImplementation((async(path:string|URL|Request,init?:RequestInit)=>{
      if(!String(path).startsWith('/api/state'))return transport(path as never,init as never);
      reads.push(String(path));
      if(reads.length===1){
        await new Promise<void>(resolve=>release=resolve);
        return Response.json({...visible,revision:99});
      }
      return Response.json({...snapshot,events:[],messages:[],revision:2});
    }) as never);
    try{
      const old=window.eval('refresh()') as Promise<void>;
      await wait(()=>expect(release).toBeDefined());
      window.eval(`(()=>{
        const revoked={...project(),id:'lost'};
        state.projects.push(revoked);
        state.tasks.push({id:'lost-task',projectId:'lost',title:'Restricted'});
        state.runs.push({id:'lost-run',taskId:'lost-task'});
        state.questions.push({id:'lost-question',taskId:'lost-task'});
        state.events.push({id:'lost-event',taskId:'lost-task'});
        state.messages.push({id:'lost-message',taskId:'lost-task'});
        taskJournals.set('lost-task',{events:[{id:'private'}]});
        taskPages.set('lost',{filter:{projectIds:['lost']}});
        selectedTaskId='lost-task';shellEntry('lost');deferredShellReads.add('lost');
        const editor=createProjectEditor(revoked);
        const slot=document.createElement('div');
        document.body.append(slot);
        AIWSPluginKit.mountView(slot,'restricted',{def:{render(root){root.textContent='Private plugin text'},unmount(){window.__unmounted=true;}}},{});
        streamLive=false;appliedStateRevision=98;
        handleStreamEvent({type:'state',revision:1,state:${JSON.stringify(snapshot)},delta:{events:[],messages:[]}});
      })()`);
      expect(window.eval('state.tasks.concat(state.runs,state.questions,state.events,state.messages).filter(item=>item.id.startsWith("lost-"))')).toEqual([]);
      expect(window.eval('[taskJournals.has("lost-task"),taskPages.has("lost"),projectShells.has("lost"),deferredShellReads.has("lost")]')).toEqual([false,false,false,false]);
      expect(window.eval('[projectEditors.size,monacoStub.editor.model.getValue(),window.__unmounted,selectedTaskId,appliedStateRevision]')).toEqual([1,'unsaved draft',true,null,1]);
      expect(window.document.body.textContent).not.toContain('Private plugin text');
      release!();await old;
      await wait(()=>expect(window.eval('appliedStateRevision')).toBe(2));
      expect(window.eval('state.access.roles[projectId]')).toBe('member');
      expect(reads).toEqual(['/api/state?journal=0','/api/state']);
      // The API-token creation dialog also has a token field. It must not block sign-in on expiry.
      await window.eval('showApiTokenCreated({token:"private",view:{name:"test"}});showSignInDialog()');
      expect(element<HTMLInputElement>('#modal[open] #field-token').type).toBe('password');
      expect(window.eval('[streamCursor,state.projects.length,projectEditors.size,monacoStub.editor.disposed]')).toEqual(['',0,0,true]);
    }finally{release?.();spy.mockRestore();}
  });
  it('does not reopen a revoked terminal tab when a pending open finishes', async () => {
    await createProject();
    const pending=window.eval(`(()=>{
      streamController.abort();
      const real=api;
      window.api=(path,method,...args)=>method==='POST'&&path.endsWith('/terminals')
        ?new Promise(resolve=>window.__finishShell=()=>resolve({id:'gone-shell',status:'running'})):real(path,method,...args);
      localStorage.setItem('aiws.project-tab.'+projectId,'terminal');
      const result=openProjectTerminal(projectId,{kind:'shell'});
      applyState({access:{roles:{[projectId]:'viewer'},actions:{terminal:'member'}}});
      window.__finishShell();
      return result;
    })()`) as Promise<unknown>;
    expect(await pending).toBeUndefined();
    expect(window.eval('[projectTab(),projectShells.has(projectId)]')).toEqual(['board',false]);
  });
  it('ignores a pre-restart response even if the previous controller had a higher revision', async () => {
    await createProject();
    window.eval('streamController.abort();streamLive=true');
    const snapshot=server.service.publicState(false),transport=window.fetch;
    let release:(()=>void)|undefined,reads=0;
    const spy=vi.spyOn(window,'fetch').mockImplementation((async(path:string|URL|Request,init?:RequestInit)=>{
      if(!String(path).startsWith('/api/state'))return transport(path as never,init as never);
      if(++reads===1){await new Promise<void>(resolve=>release=resolve);return Response.json({...snapshot,revision:99,projects:[]});}
      return Response.json({...snapshot,revision:2});
    }) as never);
    try{
      const old=window.eval('refresh()') as Promise<void>;
      await wait(()=>expect(release).toBeDefined());
      window.eval(`streamLive=false;appliedStateRevision=98;handleStreamEvent({type:'state',revision:1,state:${JSON.stringify(snapshot)}})`);
      release!();await old;
      expect(window.eval('[state.projects.length,appliedStateRevision]')).toEqual([1,2]);
      expect(reads).toBe(2);
    }finally{release?.();spy.mockRestore();}
  });
  it('shares periodic work by cadence and pauses timers and scheduled renders in hidden tabs', async () => {
    const interval=vi.spyOn(window,'setInterval'),clear=vi.spyOn(window,'clearInterval');
    const hidden=(value:boolean)=>{
      Object.defineProperty(window.document,'hidden',{value,configurable:true});
      window.document.dispatchEvent(new window.Event('visibilitychange') as unknown as Event);
    };
    try{
      window.eval('window.__stopTimers=[AIWSUI.visibleInterval(()=>{},12345),AIWSUI.visibleInterval(()=>{},12345)]');
      expect(interval.mock.calls.filter(args=>args[1]===12345)).toHaveLength(1);
      const timer=interval.mock.results[0]!.value;
      hidden(true);
      expect(clear).toHaveBeenCalledWith(timer);
      window.eval('scheduleRender()');
      expect(window.eval('[renderTimer,renderFrame]')).toEqual([null,null]);
      hidden(false);
      expect(interval.mock.calls.filter(args=>args[1]===12345)).toHaveLength(2);
      window.eval('window.__stopTimers.forEach(stop=>stop())');
    }finally{if(window.document.hidden)hidden(false);interval.mockRestore();clear.mockRestore();}
  });
  it('keeps a new card on the board when a state read older than the live stream arrives', async () => {
    await createProject();const projectId=server.service.snapshot().projects[0]!.id;
    const transport=window.fetch;let reads=0,release:(()=>void)|undefined;
    const spy=vi.spyOn(window,'fetch').mockImplementation((async(path: string | URL | Request,init?: RequestInit)=>{
      const response=await transport(path as never,init as never);
      // The first read is answered by the server now and reaches the page only after the new task's stream message.
      if(String(path).startsWith('/api/state')&&!reads++)await new Promise<void>(resolve=>release=resolve);
      return response;
    }) as never);
    try{
      const refreshed=window.eval('refresh()') as Promise<void>;
      await wait(()=>expect(release).toBeDefined());
      const created=server.service.createTask({projectId,title:'Created during a read',status:'backlog'});
      await wait(()=>expect(window.document.querySelector(`[data-open-task="${created.id}"]`)).not.toBeNull());
      release!();await refreshed;
      expect(window.eval('state.tasks.map(item=>item.id)')).toContain(created.id);
      await wait(()=>expect(window.document.querySelector(`[data-open-task="${created.id}"]`)).not.toBeNull());
      expect(reads).toBe(2);
    }finally{release?.();spy.mockRestore();}
  });

  it('accepts automatic starts during a pending ready move and unlocks dragging before refresh finishes', async () => {
    await createProject();const projectId=server.service.snapshot().projects[0]!.id;
    const blocker=server.service.createTask({projectId,title:'Prerequisite'});
    const task=server.service.createTask({projectId,title:'Automatically started',dependsOn:[blocker.id],provider:'command',terminalMode:'stream',command:{executable:process.execPath,args:['-e','setInterval(()=>{},1000)']}});
    const other=server.service.createTask({projectId,title:'Still draggable'});
    await wait(()=>expect(window.document.querySelectorAll('.task-card')).toHaveLength(3));
    const transport=window.fetch;let releaseMove:(()=>void)|undefined,releaseRefresh:(()=>void)|undefined;
    vi.spyOn(window,'fetch').mockImplementation((async(path: string | URL | Request,init?: RequestInit)=>{
      if(String(path)===`/api/tasks/${task.id}`&&init?.method==='PATCH'){
        const response=await transport(path as never,init as never);
        await new Promise<void>(resolve=>releaseMove=resolve);return response;
      }
      if(String(path).startsWith('/api/state'))await new Promise<void>(resolve=>releaseRefresh=resolve);
      return transport(path as never,init as never);
    }) as never);
    try{
      selectTask(task.id);input('#bulk-task-status','ready');click('#move-selected-tasks');
      await wait(()=>expect(server.service.task(task.id).queueReason).toContain('dependencies'));
      server.service.updateTask(blocker.id,{status:'done'});
      await wait(()=>expect(server.service.task(task.id).status).toBe('running'));
      await wait(()=>expect(element(`[data-open-task="${task.id}"]`).closest('[data-drop-status]')?.getAttribute('data-drop-status')).toBe('running'));
      click(`[data-open-task="${task.id}"]`);click('[data-detail-tab="info"]');
      expect(element<HTMLSelectElement>('#detail-status').value).toBe('running');
      releaseMove!();await wait(()=>expect(releaseRefresh).toBeDefined());
      const card=element(`[data-open-task="${other.id}"]`);
      expect(dragEvent('dragstart',card).defaultPrevented).toBe(false);
      expect(card.classList.contains('dragging')).toBe(true);dragEvent('dragend',card);
    }finally{releaseMove?.();releaseRefresh?.();await server.service.stop(server.service.task(task.id).currentRunId!);}
  });

  it.each(['Escape','blur','pointerdown','pointerup','hidden','detached source'])('recovers board updates after a lost dragend on %s', async recovery => {
    await createProject();const projectId=server.service.snapshot().projects[0]!.id;
    const task=server.service.createTask({projectId,title:'Interrupted drag'});
    await wait(()=>expect(window.document.querySelectorAll('.task-card')).toHaveLength(1));
    click('.task-card');click('[data-detail-tab="info"]');
    const card=element('.task-card');dragEvent('dragstart',card);dragEvent('dragover',element('[data-drop-status="ready"]'));
    card.dispatchEvent(new window.PointerEvent('pointercancel',{bubbles:true}) as unknown as Event);
    expect(card.classList.contains('dragging')).toBe(true);
    server.service.updateTask(task.id,{title:'Updated during drag',status:'review'});
    await wait(()=>expect(element<HTMLSelectElement>('#detail-status').value).toBe('review'));
    expect(card.textContent).toContain('Interrupted drag');
    if(recovery==='Escape')window.dispatchEvent(new window.KeyboardEvent('keydown',{key:'Escape',bubbles:true}) as unknown as Event);
    else if(recovery==='hidden'){
      const visibility=(hidden:boolean)=>{
        Object.defineProperty(window.document,'hidden',{configurable:true,value:hidden});
        window.document.dispatchEvent(new window.Event('visibilitychange'));
      };
      visibility(true);
      expect(card.classList.contains('dragging')).toBe(false);
      expect(window.document.querySelector('.drop-placeholder,.drag-over,.blocker-drop-target')).toBeNull();
      expect(window.eval('renderFrame===null&&renderTimer===null')).toBe(true);
      visibility(false);
    }
    else if(recovery==='detached source'){card.remove();dragEvent('dragend',card);}
    else window.dispatchEvent(new window.Event(recovery,{bubbles:true}));
    await wait(()=>expect(element('[data-drop-status="review"]').textContent).toContain('Updated during drag'));
    expect(window.document.querySelector('.drop-placeholder,.drag-over,.blocker-drop-target,.task-card.dragging')).toBeNull();
    expect(card.classList.contains('dragging')).toBe(false);
    const next=element('.task-card');dragEvent('dragstart',next);expect(next.classList.contains('dragging')).toBe(true);dragEvent('dragend',next);
  });

  it('drags whole cards with a drop indicator, holds board renders mid-drag and rolls back refused moves', async () => {
    await createProject();const projectId=server.service.snapshot().projects[0]!.id;
    const item=server.service.createTask({projectId,title:'Drag me'});
    await wait(()=>expect(window.document.querySelectorAll('.task-card')).toHaveLength(1));
    const card=element(`[data-open-task="${item.id}"]`);
    dragEvent('dragstart',card);expect(card.classList.contains('dragging')).toBe(true);
    expect(dragEvent('dragover',card).defaultPrevented).toBe(false);expect(window.document.querySelector('.drop-placeholder')).toBeNull();
    expect(dragEvent('dragover',element('[data-drop-status="review"] .empty-column')).defaultPrevented).toBe(true);
    expect(element('[data-drop-status="review"] .drop-placeholder').textContent).toBe('1 görevi buraya bırak');
    expect(element('[data-drop-status="review"]').classList.contains('drag-over')).toBe(true);
    dragEvent('dragover',element('[data-drop-status="ready"]'));
    expect(window.document.querySelectorAll('.drop-placeholder')).toHaveLength(1);expect(element('[data-drop-status="review"]').classList.contains('drag-over')).toBe(false);
    server.service.updateTask(item.id,{title:'Renamed while dragging'});
    await new Promise(resolve=>setTimeout(resolve,300));
    expect(card.isConnected).toBe(true);expect(element('.task-card h3').textContent).toBe('Drag me');
    dragEvent('dragend',card);
    await wait(()=>expect(element('.task-card h3').textContent).toBe('Renamed while dragging'));
    expect(window.document.querySelector('.drop-placeholder')).toBeNull();expect(window.document.querySelector('.drag-over')).toBeNull();
    const transport=window.fetch;let release:(()=>void)|undefined;
    vi.spyOn(window,'fetch').mockImplementation((async(path: string | URL | Request,init?: RequestInit)=>{
      if(String(path)===`/api/tasks/${item.id}`&&init?.method==='PATCH'){await new Promise<void>(resolve=>release=resolve);return new window.Response(JSON.stringify({error:'Move refused'}),{status:409,headers:{'Content-Type':'application/json'}});}
      return transport(path as never,init as never);
    }) as never);
    dragEvent('dragstart',element(`[data-open-task="${item.id}"]`));dragEvent('drop',element('[data-drop-status="review"]'));
    expect(element('[data-drop-status="review"]').textContent).toContain('Renamed while dragging');
    await wait(()=>expect(release).toBeDefined());release!();
    await wait(()=>expect(element('#error-banner').textContent).toContain('Move refused'));
    await wait(()=>expect(element('[data-drop-status="backlog"]').textContent).toContain('Renamed while dragging'));
    expect(element('[data-drop-status="review"]').textContent).not.toContain('Renamed while dragging');expect(server.service.task(item.id).status).toBe('backlog');
  });
  it('moves tasks by dropping them on overview columns of the same project only', async () => {
    await createProject();const projectId=server.service.snapshot().projects[0]!.id;
    const other=server.service.createProject({name:'Other workspace',repositoryPath:directory});
    const item=server.service.createTask({projectId,title:'Overview drag'});server.service.createTask({projectId:other.id,title:'Other lane'});
    click('#overview-nav');await wait(()=>expect(window.document.querySelectorAll('.task-card')).toHaveLength(2));
    dragEvent('dragstart',element(`[data-open-task="${item.id}"]`));
    expect(dragEvent('dragover',element(`[data-drop-project="${other.id}"][data-drop-status="review"]`)).defaultPrevented).toBe(false);

    expect(dragEvent('dragover',element(`[data-drop-project="${projectId}"][data-drop-status="review"]`)).defaultPrevented).toBe(true);
    dragEvent('drop',element(`[data-drop-project="${projectId}"][data-drop-status="review"]`));
    await wait(()=>expect(server.service.task(item.id).status).toBe('review'));
    await wait(()=>expect(element(`[data-drop-project="${projectId}"][data-drop-status="review"]`).textContent).toContain('Overview drag'));
  });
  it('gives every project a swimlane on the all projects board and summarises them on the dashboard page', async () => {
    await createProject();const projectId=server.service.snapshot().projects[0]!.id;
    const quiet=server.service.createProject({name:'Quiet workspace',repositoryPath:directory});
    // Backlog, not ready: the ready queue would start a ready task on its next tick and add a live run to the counts below.
    server.service.createTask({projectId,title:'Needs review',status:'review'});server.service.createTask({projectId,title:'Next up',status:'backlog'});
    click('#overview-nav');await wait(()=>expect(window.document.querySelectorAll('.task-card')).toHaveLength(2));
    expect(window.document.querySelectorAll('.swimlane-head [data-select-column]')).toHaveLength(6);expect(window.document.querySelectorAll('.overview-stat')).toHaveLength(0);expect(window.document.querySelector('.dashboard-grid')).toBeNull();
    expect(window.document.querySelectorAll('.project-board-group')).toHaveLength(2);expect(window.document.querySelector(`[data-drop-project="${projectId}"][data-drop-status="review"] [data-open-task]`)).not.toBeNull();
    click(`[data-lane-toggle="${quiet.id}"]`);expect(window.document.querySelector(`[data-drop-project="${quiet.id}"]`)).toBeNull();click(`[data-lane-toggle="${quiet.id}"]`);expect(window.document.querySelector(`[data-drop-project="${quiet.id}"]`)).not.toBeNull();
    const summaries=vi.spyOn(server.service,'dashboard'),runs=vi.spyOn(server.service,'runPage');
    click('#dashboard-nav');expect(element('#dashboard-nav').classList.contains('active')).toBe(true);expect(window.document.querySelectorAll('.overview-stat')).toHaveLength(5);expect(window.document.querySelectorAll('.dashboard-table tbody tr')).toHaveLength(2);expect(element(`.dashboard-projects [data-project="${quiet.id}"]`).textContent).toContain('Quiet workspace');
    await wait(()=>expect(window.eval('dashboardSummary.metrics?.total')).toBe(0));
    expect(summaries).toHaveBeenCalledTimes(1);
    expect(summaries.mock.calls[0]![0]).toMatchObject({days:14,timeZone:Intl.DateTimeFormat().resolvedOptions().timeZone});
    expect(runs.mock.calls.some(([query])=>query.startedSince)).toBe(false);
    window.eval("renderDashboard();renderDashboard();applyActivityUpdate({events:[],messages:[],runs:[]})");
    expect(window.eval('dashboardSummary.timer')).toBe(0);
    window.eval("dashboardSummary.until=Date.now()-1;renderDashboard();renderDashboard()");
    await wait(()=>expect(summaries).toHaveBeenCalledTimes(2));
    expect(element('.dashboard-now').textContent).toContain('Şu an çalışan agent yok');
    const reviewTask=server.service.snapshot().tasks.find(task=>task.title==='Needs review')!,at=new Date().toISOString(),usage={inputTokens:1000,outputTokens:500,cacheReadTokens:0,cacheWriteTokens:0,totalTokens:1500,costUsd:0.25,recordedAt:at};
    for(const [id,status] of [['run_dashboard_done','completed'],['run_dashboard_failed','failed']])server.service.store.state.runs.push({id,taskId:reviewTask.id,provider:'claude',status,startedAt:at,finishedAt:at,exitCode:status==='completed'?0:1,executionMode:'native',pendingCommands:[],continuation:0,terminalMode:'stream',usage} as never);
    broadcastEdits();
    await wait(()=>expect(element('.dashboard-summary').textContent).toContain('3K'));expect(window.document.querySelectorAll('.dashboard-heat-cell')).toHaveLength(168);expect(element('.dashboard-insights').textContent).toContain('2 çalışma');expect(element('.dashboard-insights').textContent).toContain('1 başarısız');expect(element('.dashboard-summary').textContent).toContain('%50');expect(element('.dashboard-summary').textContent).toContain('$0.500');
    expect(window.document.querySelectorAll('.dashboard-activity .dashboard-day')).toHaveLength(14);expect(element('.dashboard-day.is-today').getAttribute('title')).toContain('2 çalışma · 1 tamamlandı · 1 başarısız');
    expect(element('.dashboard-agent').textContent).toContain('2 çalışma');expect(element(`.dashboard-projects tbody tr:first-child [data-project="${projectId}"]`)).not.toBeNull();click('[data-dashboard-range="7"]');
    await wait(()=>expect(window.document.querySelectorAll('.dashboard-activity .dashboard-day')).toHaveLength(7));
    click('[data-dashboard-range="14"]');window.eval('window.__rangeSignal=dashboardSummary.controller.signal');click('#overview-nav');
    expect(window.eval('window.__rangeSignal.aborted')).toBe(true);
    expect(window.eval('dashboardSummary')).toBeNull();
    expect(element(`[data-open-task="${reviewTask.id}"] .card-usage`).textContent).toBe('3K token · $0.500');server.service.store.state.runs[0]!.usage={...usage,cacheReadTokens:300,costUsd:null};server.service.store.state.runs[1]!.usage={...usage,costUsd:null};broadcastEdits();await wait(()=>expect(element(`[data-open-task="${reviewTask.id}"] .card-usage`).textContent).toBe('3K token'));
    click(`[data-open-task="${reviewTask.id}"]`);click('[data-detail-tab="info"]');
    await wait(()=>expect(element('#issue-usage-title').closest('.issue-panel')?.textContent).toContain('2 çalışma'));
    const breakdown=[...element('#issue-usage-title').closest('.issue-panel')!.querySelectorAll('.usage-breakdown-row')].map(row=>row.textContent);
    expect(breakdown).toEqual([`Toplam token${(3000).toLocaleString((window as any).AIWSI18n.locale)}%100`,`Girdi${(2000).toLocaleString((window as any).AIWSI18n.locale)}%67`,'Önbellek okuma300%10',`Çıktı${(1000).toLocaleString((window as any).AIWSI18n.locale)}%33`]);
    expect(element(`[data-run-summary="run_dashboard_done"] .usage-breakdown`).textContent).toContain('Önbellek okuma300');
    click('#dashboard-nav');
    click(`.dashboard-projects [data-overview-new-task="${quiet.id}"]`);
    expect(element('#modal').hasAttribute('open')).toBe(true);expect(element<HTMLSelectElement>('#field-projectId').value).toBe(quiet.id);
  });
  it('windows large lists and columns while retaining keyboard access, selections and plugin badges', async () => {
    await createProject();
    const source=server.service.createTask({projectId:server.service.snapshot().projects[0]!.id,title:'Window base',status:'review'});
    await wait(()=>expect(element('.task-card').textContent).toContain('Window base'));
    // Drain the real project's state and page reads before switching to a synthetic live feed.
    // The 900 review tasks must belong to the live set so view changes do not evict them as old pages.
    await window.eval('streamController.abort();queuedRefresh||pendingRefresh');
    await wait(()=>expect(pageIdle()).toBe(true));
    await window.eval(`AIWSPlugins.activate({id:'acme.rows'},{activate(aiws){aiws.taskCard.addBadge({id:'row',label:'Row',render:item=>'Badge '+item.id});}})`);
    window.eval(`const source=taskById(${JSON.stringify(source.id)});
      const rows=Array.from({length:900},(_,i)=>({...source,id:'row'+i,title:'Example '+i,createdAt:new Date(1700000000000+i).toISOString(),updatedAt:new Date(1700000000000+i).toISOString()}));
      handleStreamEvent({type:'state',patch:{collections:{tasks:{remove:[source.id],upsert:rows}}}});render();`);
    const mounted=()=>window.document.querySelectorAll('#board [data-open-task]').length;
    expect(mounted()).toBeLessThan(40);
    expect(window.eval('visibleBoardTaskIds().length')).toBe(900);
    const column=element('[data-board-column="review"]');
    column.scrollTop=50000;column.dispatchEvent(new window.Event('scroll') as unknown as Event);
    await wait(()=>expect(element('[data-open-task="row400"]').textContent).toContain('Badge row400'));
    click('[data-board-column="review"] [data-select-column]');
    expect(window.eval('selectedBoardTasks.size')).toBe(900);
    click('#list-view');
    expect(element('.task-list').getAttribute('aria-rowcount')).toBe('901');
    expect(mounted()).toBeLessThan(48);
    expect(element('[data-open-task="row0"]').getAttribute('aria-pressed')).toBe('true');
    click('#clear-task-selection');selectTask('row0');
    const board=element('#board');board.scrollTop=15200;board.dispatchEvent(new window.Event('scroll') as unknown as Event);
    await wait(()=>expect(element('[data-open-task="row400"]').getAttribute('aria-rowindex')).toBe('402'));
    const row=element('[data-open-task="row400"]');
    row.dispatchEvent(new window.MouseEvent('click',{shiftKey:true,bubbles:true}) as unknown as Event);
    expect(window.eval('selectedBoardTasks.size')).toBe(401);
    row.focus();row.dispatchEvent(new window.KeyboardEvent('keydown',{key:'End',bubbles:true,cancelable:true}) as unknown as Event);
    expect(window.document.activeElement?.getAttribute('data-open-task')).toBe('row899');
    const last=element('[data-open-task="row899"]');
    last.dispatchEvent(new window.KeyboardEvent('keydown',{key:'Tab',shiftKey:true,bubbles:true,cancelable:true}) as unknown as Event);
    expect(window.document.activeElement?.getAttribute('data-open-task')).toBe('row898');
    expect(mounted()).toBeLessThan(48);
    input('#search','Example 345');element('#search').dispatchEvent(new window.Event('input',{bubbles:true}) as unknown as Event);
    expect(mounted()).toBe(1);expect(window.eval('[...selectedBoardTasks]')).toEqual(['row345']);
    // Dragging to a different part of the ready queue keeps the drag source connected
    // and includes every unmounted task in the reorder request.
    window.eval(`query='';view='board';listSort=null;
      state.tasks.forEach(item=>item.status='ready');stateVersion++;renderBoard();
      reorderReadyTasks=async ids=>{window.__readyOrder=ids;};showTaskRow('row400');`);
    const card=element('[data-open-task="row400"]'),ready=element('[data-board-column="ready"]');
    dragEvent('dragstart',card);window.eval("showTaskRow('row850')");
    expect(card.isConnected).toBe(true);
    dragEvent('dragover',ready);dragEvent('drop',ready);
    expect(window.eval('window.__readyOrder?.length')).toBe(900);
    expect(window.eval('window.__readyOrder.at(-1)')).toBe('row400');
    expect(window.eval('window.__readyOrder[400]')).toBe('row401');
  });
  it('sorts the list view from its headers, toggles direction and remembers the choice', async () => {
    await createProject();const projectId=server.service.snapshot().projects[0]!.id;
    server.service.createTask({projectId,title:'Bravo',status:'review'});server.service.createTask({projectId,title:'alpha'});server.service.createTask({projectId,title:'Charlie',status:'ready'});
    await wait(()=>expect(window.document.querySelectorAll('.task-card')).toHaveLength(3));click('#list-view');
    const titles=()=>[...window.document.querySelectorAll('#board tbody tr')].map(row=>row.children[2]!.textContent);
    const sortState=(key:string)=>element(`[data-sort-list="${key}"]`).closest('th')!.getAttribute('aria-sort');
    expect(titles()).toEqual(['Bravo','alpha','Charlie']);expect(sortState('title')).toBe('none');
    click('[data-sort-list="title"]');expect(titles()).toEqual(['alpha','Bravo','Charlie']);expect(sortState('title')).toBe('ascending');
    click('[data-sort-list="title"]');expect(titles()).toEqual(['Charlie','Bravo','alpha']);expect(sortState('title')).toBe('descending');
    click('[data-sort-list="status"]');expect(titles()).toEqual(['alpha','Charlie','Bravo']);expect(sortState('status')).toBe('ascending');expect(sortState('title')).toBe('none');
    expect(JSON.parse(window.localStorage.getItem('aiws.list-sort')!)).toEqual({key:'status',dir:'asc'});
    expect(element('#task-panel').hidden).toBe(true);
    click('th.list-select [data-select-column]');expect(element('#task-selection-count').textContent).toBe('3 görev seçili');expect(titles()).toEqual(['alpha','Charlie','Bravo']);
    click('[data-select-column]');expect(element('#task-selection-count').textContent).toBe('0 görev seçili');
    await closeWindow(window, pageIdle);
    await mountRenderer({'aiws.view':'list','aiws.list-sort':JSON.stringify({key:'status',dir:'desc'})});
    await wait(()=>expect(titles()).toEqual(['Bravo','Charlie','alpha']));expect(sortState('status')).toBe('descending');
    click('[data-sort-list="updated"]');expect(sortState('updated')).toBe('ascending');expect(JSON.parse(window.localStorage.getItem('aiws.list-sort')!)).toEqual({key:'updated',dir:'asc'});
  });

  it('supports keyboard selection in list view and prunes filtered or other-project selections', async () => {
    await createProject();const projectId=server.service.snapshot().projects[0]!.id;
    const first=server.service.createTask({projectId,title:'Visible task'});const second=server.service.createTask({projectId,title:'Other task'});
    await wait(()=>expect(window.document.querySelectorAll('.task-card')).toHaveLength(2));click('#list-view');
    element(`tr[data-open-task="${first.id}"]`).dispatchEvent(new window.KeyboardEvent('keydown',{key:' ',ctrlKey:true,bubbles:true,cancelable:true}) as unknown as Event);
    expect(element(`tr[data-open-task="${first.id}"]`).getAttribute('aria-pressed')).toBe('true');
    selectTask(second.id);expect(element('#task-selection-count').textContent).toBe('2 görev seçili');
    input('#search','Visible');element('#search').dispatchEvent(new window.Event('input',{bubbles:true}) as unknown as Event);
    expect(element('#task-selection-count').textContent).toBe('1 görev seçili');
    input('#bulk-task-status','done');click('#move-selected-tasks');
    await wait(()=>expect(server.service.task(first.id).status).toBe('done'));
    await wait(()=>expect(element<HTMLButtonElement>('#move-selected-tasks').disabled).toBe(true));
    selectTask(first.id);
    const other=server.service.createProject({name:'Other project',repositoryPath:directory});
    await wait(()=>expect(window.document.querySelector(`[data-project="${other.id}"]`)).not.toBeNull());click(`[data-project="${other.id}"]`);
    expect(element('#task-selection-count').textContent).toBe('0 görev seçili');expect(element('#task-selection-controls').hidden).toBe(true);
  });

  it('keeps failed moves selected while moving the rest through the real API', async () => {
    await createProject();const projectId=server.service.snapshot().projects[0]!.id;
    // A task whose merge and cleanup are still running refuses every move except Done.
    const blocked=server.service.createTask({projectId,title:'Merging task'});
    server.service.store.state.tasks.find(task=>task.id===blocked.id)!.status='completing';
    const movable=server.service.createTask({projectId,title:'Movable task'});
    await wait(()=>expect(window.document.querySelectorAll('.task-card')).toHaveLength(2));
    selectTask(blocked.id);selectTask(movable.id);input('#bulk-task-status','ready');click('#move-selected-tasks');
    await wait(()=>expect(server.service.task(movable.id).status).toBe('ready'));
    await wait(()=>expect(element('#error-banner').textContent).toContain('Merging task'));
    await wait(()=>expect(element('#task-selection-count').textContent).toBe('1 görev seçili'));
    expect(element(`[data-open-task="${blocked.id}"]`).classList.contains('bulk-selected')).toBe(true);
    expect(server.service.task(blocked.id).status).toBe('completing');
    await wait(()=>expect(element<HTMLButtonElement>('#clear-task-selection').disabled).toBe(false));click('#clear-task-selection');expect(element('#task-selection-count').textContent).toBe('0 görev seçili');
  });

  it.each([['backlog','ready'],['ready','backlog']] as const)('keeps moving every selected task from %s to %s when state patches arrive mid bulk move', async (from,to) => {
    await createProject();const projectId=server.service.snapshot().projects[0]!.id;
    // An unfinished prerequisite keeps tasks in Ready instead of starting them.
    const blocker=server.service.createTask({projectId,title:'Prerequisite'});
    const items=['Bulk one','Bulk two','Bulk three'].map(title=>server.service.createTask({projectId,title,status:from,dependsOn:[blocker.id]}));
    await wait(()=>expect(window.document.querySelectorAll('.task-card')).toHaveLength(4));
    const transport=window.fetch;let release:(()=>void)|undefined;
    vi.spyOn(window,'fetch').mockImplementation((async(path: string | URL | Request,init?: RequestInit)=>{
      if(String(path)===`/api/tasks/${items[0]!.id}`&&init?.method==='PATCH'){
        const response=await transport(path as never,init as never);
        await new Promise<void>(resolve=>release=resolve);return response;
      }
      return transport(path as never,init as never);
    }) as never);
    try{
      for(const item of items)selectTask(item.id);
      input('#bulk-task-status',to);click('#move-selected-tasks');
      await wait(()=>expect(release).toBeDefined());
      // The first move's own patch may already be in before this line, so another change makes sure one arrives mid move.
      const version=window.eval('stateVersion') as number;server.service.updateTask(blocker.id,{title:'Prerequisite (edited)'});
      await wait(()=>expect(window.eval('stateVersion')).toBeGreaterThan(version));
      release!();
      await wait(()=>expect(items.map(item=>server.service.task(item.id).status)).toEqual([to,to,to]));
      await wait(()=>expect(items.every(item=>element(`[data-open-task="${item.id}"]`).closest('[data-drop-status]')?.getAttribute('data-drop-status')===to)).toBe(true));
    }finally{release?.();}
  });

  it('queues board moves when execution slots are occupied without showing a move error', async () => {
    await createProject(); const projectId=server.service.snapshot().projects[0]!.id;
    server.service.updateSettings({maxConcurrent:1});
    const occupied=server.service.createTask({projectId,title:'Delivering'});
    server.service.task(occupied.id).status='completing';
    const task=server.service.createTask({projectId,title:'Wait for capacity',provider:'command',command:{executable:process.execPath,args:['-e','console.log("queued")']}});
    await wait(()=>expect(window.document.querySelector(`[data-open-task="${task.id}"]`)).not.toBeNull());
    selectTask(task.id);input('#bulk-task-status','running');click('#move-selected-tasks');
    await wait(()=>expect(server.service.task(task.id).status).toBe('ready'));
    await wait(()=>expect(element('#toast').textContent).toContain('Hazır kuyruğuna alındı'));
    expect(element('#error-banner').hidden).toBe(true);
    expect(server.service.snapshot().runs).toHaveLength(0);
    await wait(()=>expect(element(`[data-drop-status="ready"] [data-open-task="${task.id}"]`)).toBeTruthy());
  });

  it('toggles selection with Ctrl/Command, clears with Escape, and starts bulk moves using runs', async () => {
    await createProject();const projectId=server.service.snapshot().projects[0]!.id;
    await mkdir(join(directory,'second-workspace'));const secondProject=server.service.createProject({name:'Second workspace',repositoryPath:join(directory,'second-workspace')});
    const items=['Run first','Run second'].map((title,index)=>server.service.createTask({projectId:index?secondProject.id:projectId,title,provider:'command',command:{executable:process.execPath,args:['-e','console.log("bulk run")']}}));
    click('#overview-nav');
    await wait(()=>expect(window.document.querySelectorAll('.task-card')).toHaveLength(2));
    const modifiedClick=(id:string,modifier:'ctrlKey'|'metaKey')=>element(`[data-open-task="${id}"]`).dispatchEvent(new window.MouseEvent('click',{bubbles:true,[modifier]:true}) as unknown as Event);
    modifiedClick(items[0]!.id,'ctrlKey');modifiedClick(items[1]!.id,'metaKey');expect(element('#task-selection-count').textContent).toBe('2 görev seçili');
    modifiedClick(items[0]!.id,'ctrlKey');expect(element('#task-selection-count').textContent).toBe('1 görev seçili');
    window.document.body.dispatchEvent(new window.KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}) as unknown as Event);expect(element('#task-selection-count').textContent).toBe('0 görev seçili');
    selectTask(items[0]!.id);selectTask(items[1]!.id);input('#bulk-task-status','running');click('#move-selected-tasks');click('#move-selected-tasks');
    await wait(()=>expect(server.service.snapshot().runs).toHaveLength(2));
    await wait(()=>expect(element('#task-selection-count').textContent).toBe('0 görev seçili'));
    expect(server.service.snapshot().runs.map(run=>run.taskId).sort()).toEqual(items.map(item=>item.id).sort());
  });

  it('moves tasks with drag/drop and keyboard-accessible status control', async () => {
    // With the system on, the ready queue would start the dropped task before its Ready status could be read.
    server.service.updateSettings({ systemEnabled: false });
    await createProject(); await createTask();
    const drag = new window.Event('dragstart', { bubbles: true });
    Object.defineProperty(drag, 'dataTransfer', { value: { setData: vi.fn(), effectAllowed: '' } });
    element('.task-card [data-task-drag]').dispatchEvent(drag as unknown as Event);
    const drop = new window.Event('drop', { bubbles: true, cancelable: true });
    element('[data-drop-status="ready"]').dispatchEvent(drop as unknown as Event);
    await wait(() => expect(server.service.snapshot().tasks[0]?.status).toBe('ready'));
    click('[data-detail-tab="info"]');input('#detail-status', 'review'); element('#detail-status').dispatchEvent(new window.Event('change', { bubbles: true }) as unknown as Event);
    await wait(() => expect(server.service.snapshot().tasks[0]?.status).toBe('review'));
    await wait(() => expect(element('[data-drop-status="review"]').textContent).toContain('Implement renderer flow'));
  });
  it('notifies once across projects and opens the correct approval without stealing draft focus', async () => {
    await createProject();
    const other = server.service.createProject({name:'Other workspace',repositoryPath:directory});
    const task = server.service.createTask({projectId:other.id,title:'Permission task',provider:'command',command:{executable:process.execPath,args:['-e','setInterval(()=>{},1000)']}});
    const run = server.service.startTask(task.id);
    const notify = vi.fn().mockResolvedValue(true);
    (window as unknown as {aiwsDesktop:unknown}).aiwsDesktop={notifyQuestion:notify};window.document.hasFocus=()=>false;
    const request = server.service.ask(run.id,{text:'Allow deployment to staging?',kind:'approval'});
    await wait(()=>expect(notify).toHaveBeenCalledOnce());
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({id:request.id,taskId:task.id,title:'Onayın gerekiyor · Permission task',body:'Other workspace — Allow deployment to staging?'}));
    expect(element('.input-request-toast').textContent).toContain('Permission task');
    expect(element('#breadcrumb-project').textContent).toBe('Renderer QA');
    // The toast and the header's notifications react to the stream at once.
    expect(element('#notifications-list').textContent).toContain('Other workspace');
    expect(element('#notifications-badge').hidden).toBe(false);expect(element('#notifications-badge').textContent).toBe('1');
    window.eval('refresh()'); await new Promise(resolve=>setTimeout(resolve,100)); expect(notify).toHaveBeenCalledOnce();
    click('#input-request-toasts [data-open-question]');
    expect(element('#breadcrumb-project').textContent).toBe('Other workspace');
    await consoleMounted();expect(element('.cv-question').textContent).toContain('Onayın gerekiyor');
    expect(window.document.activeElement?.id).toBe(`answer-${request.id}`);
    // Opening the request fades its toast out and clears its badge.
    expect(element('#notifications-badge').hidden).toBe(true);
    await wait(()=>expect(window.document.querySelectorAll('.input-request-toast')).toHaveLength(0));
    input(`#answer-${request.id}`,'Only staging');click('.cv-question-dock [value="approve"]');
    await wait(()=>expect(server.service.snapshot().questions.find(item=>item.id===request.id)?.answer).toBe('Onaylandı.\n\nOnly staging'));
    await wait(()=>expect(element('.cv-question-dock').hidden).toBe(true));
    await wait(()=>expect(element('#notifications-list').children).toHaveLength(0));expect(element('#notifications-empty').hidden).toBe(false);
    expect(element('.cv-exchange .cv-answer').textContent).toContain('Only staging');
    await server.service.stop(run.id);
    await wait(()=>expect(window.document.querySelectorAll('.input-request-toast')).toHaveLength(0));
  });

  it('opens the waiting task from the header notifications and keeps its panel open', async () => {
    await createProject();
    const project = server.service.snapshot().projects[0]!;
    const task = server.service.createTask({projectId:project.id,title:'Waiting task',provider:'command',command:{executable:process.execPath,args:['-e','setInterval(()=>{},1000)']}});
    const run = server.service.startTask(task.id);
    expect(element('#notifications-badge').hidden).toBe(true);
    const request = server.service.ask(run.id,{text:'| Which | option?'});
    await wait(()=>expect(element('#notifications-badge').textContent).toBe('1'));
    expect(element('#notifications-badge').hidden).toBe(false);expect(element('#notifications-menu').hidden).toBe(true);expect(element('.input-request-toast').textContent).toContain('Waiting task');
    // Looking at the dropdown clears the badge and the request stays listed until it settles.
    click('#notifications-button');
    expect(element('#notifications-menu').hidden).toBe(false);expect(element('#notifications-button').getAttribute('aria-expanded')).toBe('true');expect(element('#notifications-badge').hidden).toBe(true);
    expect(element('#notifications-menu').textContent).toContain('Waiting task');expect(element('#notifications-menu').textContent).not.toContain('|');
    expect(element('#notifications-empty').hidden).toBe(true);expect(element('#notifications-foot').hidden).toBe(true);
    expect(window.document.activeElement).toBe(element(`#notifications-list [data-open-question="${request.id}"]`));
    element('#notifications').dispatchEvent(new window.KeyboardEvent('keydown',{key:'Escape',bubbles:true}));
    expect(element('#notifications-menu').hidden).toBe(true);expect(window.document.activeElement?.id).toBe('notifications-button');
    click('#notifications-button');click('#board');expect(element('#notifications-menu').hidden).toBe(true);
    click('#notifications-button');click(`#notifications-list [data-open-question="${request.id}"]`);
    expect(element('#notifications-menu').hidden).toBe(true);
    expect(element('#task-panel').hidden).toBe(false);expect(element('#task-detail-title').textContent).toBe('Waiting task');
    await consoleMounted();expect(window.document.activeElement?.id).toBe(`answer-${request.id}`);
    await server.service.stop(run.id);
  });

  it('shows Awaiting reply only while a request is pending, not for a waiting status left after the answer', async () => {
    await createProject();
    const header = (questions: unknown[]) => window.eval(`state.runs=[...state.runs,{id:'run_x',taskId:'task_x',status:'waiting',startedAt:new Date().toISOString()}];state.questions=${JSON.stringify(questions)};stateVersion++;headerRunAction({id:'task_x',status:'waiting'},{id:'run_x',taskId:'task_x',status:'waiting'},true)`) as string;
    expect(header([{ id: 'question_x', runId: 'run_x', taskId: 'task_x', status: 'pending', kind: 'question' }])).toContain('data-open-question="question_x"');
    // The answer settled the request while the stale waiting status lingered: the badge must go.
    const stale = header([{ id: 'question_x', runId: 'run_x', taskId: 'task_x', status: 'answered', kind: 'question' }]);
    expect(stale).not.toContain('Yanıt bekliyor'); expect(stale).toContain('Çalışıyor');
  });

  it('streams questions, preserves typed commands, answers, pauses, resumes, and stops a real process', async () => {
    await createProject();
    const project = server.service.snapshot().projects[0]!;
    const task = server.service.createTask({ projectId: project.id, title: 'Controlled process', provider: 'command', terminalMode: 'stream', command: { executable: process.execPath, args: ['-e', 'console.log("live output");setInterval(()=>{},1000)'] } });
    await wait(() => expect(window.document.querySelectorAll('.task-card')).toHaveLength(1));
    click(`[data-open-task="${task.id}"]`); server.service.startTask(server.service.snapshot().tasks[0]!.id);
    click('[data-detail-tab="console"]');
    await wait(()=>expect(element('.header-run-action').textContent).toBe('Çalışıyor'));await wait(() => expect(window.document.querySelector('#task-message-form')).not.toBeNull());
    expect(window.document.querySelector('[data-action="edit-task"]')).toBeNull();click('[data-detail-tab="info"]');
    for(const selector of ['#info-model-trigger','#info-provider','#info-model-choice'])expect(element<HTMLSelectElement>(selector).disabled,selector).toBe(true);expect(element<HTMLSelectElement>('#detail-status').disabled).toBe(false);
    expect(element('[data-info-row="model"]').getAttribute('title')).toContain('Çalışma sürerken değiştirilemez');expect(element<HTMLInputElement>('#info-title').disabled).toBe(false);
    commit('#info-title','Controlled process renamed');await wait(()=>expect(server.service.task(task.id).title).toBe('Controlled process renamed'));click('[data-detail-tab="console"]');
    const run = server.service.snapshot().runs[0]!;
    click('[data-action="delete-task"]');submit('#modal form');await wait(()=>expect(element('.form-error').textContent).toMatch(/active|stop|running|clos/i));expect(server.service.snapshot().tasks).toHaveLength(1);click('[data-action="close-modal"]');
    await wait(() => expect(element('.cv-timeline').textContent).toContain('live output'));
    input('#task-message-input', 'Keep this draft'); element('#task-message-input').focus();
    const question = server.service.ask(run.id, { text: 'Which option should I choose?' });
    await wait(() => expect(element('.cv-question').textContent).toContain('Which option should I choose?'));
    expect((element('#task-message-input') as HTMLInputElement).value).toBe('Keep this draft');
    expect(element('#notifications-list').children).toHaveLength(1);
    // The open task docks the request itself, so no toast covers the panel and nothing is new.
    expect(window.document.querySelectorAll('.input-request-toast')).toHaveLength(0);expect(element('#notifications-badge').hidden).toBe(true);
    expect(element('#task-detail-title').textContent).toBe('Controlled process renamed');
    window.eval('refresh()');
    expect(window.document.activeElement?.id).toBe('task-message-input');
    click('.header-run-action[data-open-question]');
    expect(window.document.activeElement?.id).toBe(`answer-${question.id}`);
    input(`#answer-${question.id}`, 'Choose option A'); submit('[data-cv-question]');
    await wait(() => expect(server.service.snapshot().questions[0]?.answer).toBe('Choose option A'));
    await wait(() => expect(window.document.querySelector('[data-cv-question]')).toBeNull());
    expect(server.service.snapshot().questions[0]?.answer).toBe('Choose option A');
    await wait(() => expect(window.document.querySelectorAll('.input-request-toast')).toHaveLength(0));
    input('#task-message-input', 'Then verify tests'); submit('#task-message-form');
    await wait(() => expect(server.service.snapshot().runs[0]?.pendingCommands).toContain('Then verify tests'));
    click('[data-run-action="pause"]'); await wait(() => expect(server.service.snapshot().runs[0]?.status).toBe('paused'));
    await wait(() => expect(window.document.querySelector('[data-run-action="resume"]')).not.toBeNull());
    click('[data-run-action="resume"]'); await wait(() => expect(server.service.snapshot().runs[0]?.status).toBe('running'));
    await wait(() => expect(window.document.querySelector('[data-run-action="stop"]')).not.toBeNull());
    click('[data-run-action="stop"]'); await wait(() => expect(server.service.snapshot().runs[0]?.status).toBe('cancelled'));
    await wait(() => expect(element('.header-run-action').dataset.runAction).toBe('restart'));
  },20000);
  it('surfaces API validation errors, filters tasks, and safely renders task text', async () => {
    await createProject(); await createTask('<img src=x onerror=alert(1)>');
    expect(window.document.querySelector('.task-card h3 img')).toBeNull();
    expect(element('.task-card h3').textContent).toBe('<img src=x onerror=alert(1)>');
    input('#search', 'not found'); element('#search').dispatchEvent(new window.Event('input', { bubbles: true }) as unknown as Event);
    expect(window.document.querySelectorAll('.task-card')).toHaveLength(0);
    // A filtered empty board says nothing matched and clears the filters in one click.
    expect(element('.empty-column').textContent).toContain('Eşleşen görev yok');click('[data-clear-board-filters]');
    expect(element<HTMLInputElement>('#search').value).toBe('');expect(window.document.querySelectorAll('.task-card')).toHaveLength(1);
    // The search also matches the task key and label names, case-insensitively; Escape in the search clears it.
    const created = server.service.snapshot().tasks[0]!; server.service.updateTask(created.id, { tags: ['Frontend'] });
    for (const needle of [`aiws-${created.id.replace(/^task_/,'').slice(0,6)}`, 'frontend']) {
      await wait(() => { input('#search', needle); element('#search').dispatchEvent(new window.Event('input', { bubbles: true }) as unknown as Event); expect(window.document.querySelectorAll('.task-card')).toHaveLength(1); });
    }
    element('#search').dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }) as unknown as Event);
    expect(element<HTMLInputElement>('#search').value).toBe('');expect(window.document.querySelectorAll('.task-card')).toHaveLength(1);
    click('#project-tab-settings'); input('#settings-field-repositoryPath', 'relative/path'); submit('#project-settings-form');
    await wait(() => expect(element('#project-settings-form .form-error').textContent).toContain('absolute'));
    expect(element('#project-settings-save-state').textContent).toBe('Kaydedilemedi');expect(element<HTMLInputElement>('#settings-field-repositoryPath').value).toBe('relative/path');
  });
  it('shows retained PR changes and links after a task branch is removed', async () => {
    await createProject();
    vi.spyOn(ControlGitHub.prototype,'pullRequestChanges').mockResolvedValue({root:null,branch:null,base:null,files:[{path:'saved.txt',status:'added',additions:1,deletions:0}],patches:{'saved.txt':'@@ -0,0 +1 @@\n+retained change'},additions:1,deletions:0,truncated:false});
    // The code host the project is connected to keeps the pull request's files after its branch is gone.
    const project=server.service.updateProject(server.service.snapshot().projects[0]!.id,{connection:{host:'github',repository:'owner/repo',owner:'owner',number:1}});
    const item=server.service.createTask({projectId:project.id,title:'PR history',status:'done',pullRequest:{number:41,url:'https://github.com/owner/repo/pull/41',merged:true}});
    await wait(()=>expect(window.document.querySelector(`[data-open-task="${item.id}"]`)).not.toBeNull());
    click(`[data-open-task="${item.id}"]`);
    await wait(()=>expect(window.document.querySelector('[data-open-changes]')).not.toBeNull());
    expect(element('.issue-timestamps a').textContent).toContain('PR #41');
    click('[data-open-changes]');
    await wait(()=>expect(element('#child-changes-host').textContent).toContain('saved.txt'));
    expect(element('.changes-summary').textContent).toContain('Pull request değişiklikleri');
    expect(element('.changes-summary a').getAttribute('href')).toBe('https://github.com/owner/repo/pull/41');
    expect(window.document.querySelector('[data-changes-merge]')).toBeNull();
  });

  it('shows the pull request of each run in its summary', async () => {
    await createProject();
    const project=server.service.snapshot().projects[0]!,at=new Date().toISOString();
    const item=server.service.createTask({projectId:project.id,title:'Two deliveries',status:'done'});
    const addRun=(id:string,number?:number)=>server.service.store.state.runs.push({id,taskId:item.id,provider:'codex',status:'completed',startedAt:at,finishedAt:at,exitCode:0,executionMode:'native',pendingCommands:[],continuation:0,terminalMode:'stream',...(number?{pullRequest:{number,url:`https://github.com/owner/repo/pull/${number}`}}:{})} as never);
    addRun('run_first',41);addRun('run_second',42);addRun('run_none');
    broadcastEdits();
    await wait(()=>expect(window.document.querySelector(`[data-open-task="${item.id}"]`)).not.toBeNull());
    click(`[data-open-task="${item.id}"]`);
    await wait(()=>expect(window.document.querySelector('[data-run-summary="run_second"]')).not.toBeNull());
    expect(element('[data-run-summary="run_first"] > summary .run-summary-pull').getAttribute('href')).toBe('https://github.com/owner/repo/pull/41');
    expect(element('[data-run-summary="run_second"] > summary .run-summary-pull').textContent).toContain('PR #42');
    expect(window.document.querySelector('[data-run-summary="run_none"] .run-summary-pull')).toBeNull();
  });
  it('persists theme and execution settings and keeps completed runs separate from task approval', async () => {
    const original = window.document.documentElement.dataset.theme;
    click('#theme-button'); expect(window.document.documentElement.dataset.theme).not.toBe(original);expect(element('#theme-button').getAttribute('aria-label')).toBe(original==='dark'?'Koyu temaya geç':'Açık temaya geç');
    expect(window.localStorage.getItem('aiws.theme')).toBe(window.document.documentElement.dataset.theme);
    click('#settings-button'); expect(element('#modal').hasAttribute('open')).toBe(false); expect(element<HTMLSelectElement>('#field-defaultProvider').value).toBe('codex'); edit('#field-defaultProvider', 'claude'); edit('#field-maxConcurrent', '5'); expect(element<HTMLSelectElement>('#field-reviewSlot').value).toBe('keep'); edit('#field-reviewSlot', 'release'); click('#settings-tab-git'); edit('#field-taskMergeMode','pull-request'); click('#settings-tab-voice'); expect(element<HTMLSelectElement>('#field-voiceProvider').value).toBe('claude'); expect([...element<HTMLSelectElement>('#field-voiceProvider').options].map(option => option.value)).toEqual(['codex', 'claude']); edit('#field-voiceProvider', 'codex'); expect(element('#settings-tab-voice').classList.contains('has-changes')).toBe(true); expect(element('#voice-panel .voice-provider').getAttribute('data-provider')).toBe('claude'); click('#settings-tab-git'); edit('#field-autoSyncSeconds', '0'); submit('#settings-form');
    await wait(() => expect(server.service.snapshot().settings.maxConcurrent).toBe(5));
    expect(server.service.snapshot().settings).toMatchObject({ defaultProvider: 'claude', voiceProvider: 'codex', autoSyncSeconds: 0, taskMergeMode:'pull-request', reviewSlot:'release' });
    expect(element('#voice-panel .voice-provider').getAttribute('data-provider')).toBe('codex');
    expect(element<HTMLImageElement>('#voice-panel .voice-provider .provider-icon img').getAttribute('src')).toBe('/icons/codex.svg');
    await wait(()=>expect(element('#settings-save-status').textContent).toBe('Kaydedildi'));click('#settings-tab-general');expect(element<HTMLSelectElement>('#field-defaultProvider').value).toBe('claude');expect(element<HTMLInputElement>('#field-maxConcurrent').value).toBe('5');expect(element<HTMLSelectElement>('#field-reviewSlot').value).toBe('release');
    // The execution modes are the service's registered execution backends.
    click('#settings-tab-execution');expect([...element<HTMLSelectElement>('#field-executionMode').options].map(option=>[option.value,option.textContent])).toEqual([['native','Bu sistem (native)'],['docker','Docker container'],['kubernetes','Kubernetes Job']]);expect(element<HTMLSelectElement>('#field-executionMode').value).toBe('native');
    // The worker image is marked unused while agents run on this system.
    expect(element('#field-dockerImage').getAttribute('aria-describedby')).toBe('docker-image-hint');
    await createProject();
    const project = server.service.snapshot().projects[0]!;
    const task = server.service.createTask({ projectId: project.id, title: 'Finite process', provider: 'command', command: { executable: process.execPath, args: ['-e', 'console.log("done")'] } });
    await wait(() => expect(window.document.querySelectorAll('.task-card')).toHaveLength(1));
    click(`[data-open-task="${task.id}"]`); server.service.startTask(server.service.snapshot().tasks[0]!.id);
    await wait(() => expect(server.service.snapshot().runs[0]?.status).toBe('completed'));
    await wait(() => expect(element('[data-drop-status="review"]').textContent).toContain('Finite process'));
    expect(server.service.snapshot().tasks[0]?.status).toBe('review');
    expect(window.document.querySelector('#command-form')).toBeNull();
  });
  it('dictates without repeating revised phrases, stops cleanly on Escape, and does not carry text across fields', async () => {
    await createProject();
    const sockets: Array<{ url: string; onmessage: ((event: { data: string }) => void) | null; onclose: (() => void) | null; close: () => void; send: (data: unknown) => void; readyState: number }> = [];
    class FakeWebSocket {
      static OPEN = 1;
      url: string; binaryType = ''; readyState = 1;
      onmessage: ((event: { data: string }) => void) | null = null;
      onclose: (() => void) | null = null;
      onerror: (() => void) | null = null;
      constructor(url: string) { this.url = url; sockets.push(this); }
      send() {}
      close() { this.readyState = 3; this.onclose?.(); }
    }
    Object.defineProperty(window.navigator, 'mediaDevices', { configurable: true, value: { getUserMedia: async () => ({ getTracks: () => [{ stop() {} }] }) } });
    (window as unknown as Record<string, unknown>).AudioContext = class { audioWorklet = { addModule: async () => {} }; createMediaStreamSource() { return { connect() {} }; } close() { return Promise.resolve(); } };
    (window as unknown as Record<string, unknown>).AudioWorkletNode = class { port = { onmessage: null }; };
    (window as unknown as Record<string, unknown>).WebSocket = FakeWebSocket;
    const popover = (selector: string) => {
      const target = element(selector) as HTMLElement & { showPopover?: () => void; hidePopover?: () => void };
      const state = { open: false };
      target.showPopover = () => { state.open = true; };
      target.hidePopover = () => { state.open = false; };
      const origMatches = target.matches.bind(target);
      target.matches = (query: string) => query === ':popover-open' ? state.open : origMatches(query);
      return state;
    };
    const panel = element('#voice-panel');
    popover('#voice-panel');
    const micButton = popover('#voice-button');
    // happy-dom lays nothing out; a field without a size counts as out of view and gets no button.
    const laidOut = (field: HTMLElement) => { field.getBoundingClientRect = () => ({ left: 20, top: 40, right: 320, bottom: 72, width: 300, height: 32, x: 20, y: 40, toJSON() { return this; } }) as DOMRect; };

    // Focusing a field offers the microphone button; the shortcut starts dictation and takes the button away.
    const search = element<HTMLInputElement>('#search');
    laidOut(search); search.focus();
    expect(micButton.open).toBe(true);
    expect(element('#voice-button svg')).toBeTruthy();
    expect(element('#voice-button').parentElement).toBe(window.document.body);
    search.dispatchEvent(new window.KeyboardEvent('keydown', { code: 'KeyM', key: 'M', ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }) as unknown as Event);
    await wait(() => expect(sockets).toHaveLength(1));
    expect(micButton.open).toBe(false);
    expect(sockets[0]!.url).toContain('provider=claude');
    expect(element('#voice-panel .voice-provider').getAttribute('data-provider')).toBe('claude');
    expect(element<HTMLImageElement>('#voice-panel .voice-provider .provider-icon img').getAttribute('src')).toBe('/icons/claude.png');

    sockets[0]!.onmessage?.({ data: JSON.stringify({ type: 'ready' }) });
    // First phrase is finalized, then a revised second phrase arrives and is re-punctuated without duplicating words.
    sockets[0]!.onmessage?.({ data: JSON.stringify({ type: 'transcript', text: 'merhaba dünya', final: true }) });
    expect(search.value).toBe('merhaba dünya');
    // Post-endpoint duplicate of the same phrase must be ignored.
    sockets[0]!.onmessage?.({ data: JSON.stringify({ type: 'transcript', text: 'Merhaba dünya.', final: true }) });
    expect(search.value).toBe('Merhaba dünya.');
    // Second utterance in the same session:
    sockets[0]!.onmessage?.({ data: JSON.stringify({ type: 'transcript', text: 'bu ikinci cümle', final: true }) });
    expect(search.value).toBe('Merhaba dünya. bu ikinci cümle');

    // Pressing Escape closes immediately without duplicating the text.
    search.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }) as unknown as Event);
    expect(search.value).toBe('Merhaba dünya. bu ikinci cümle');
    expect(panel.dataset.state).toBeUndefined();
    expect(micButton.open).toBe(true);
    // Typing in the field fades the button out; pressing the mouse in a field brings it back.
    search.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'a', bubbles: true, cancelable: true }) as unknown as Event);
    expect(element('#voice-button').classList.contains('is-away')).toBe(true);
    search.dispatchEvent(new window.MouseEvent('pointerdown', { button: 0, bubbles: true }) as unknown as Event);
    expect(element('#voice-button').classList.contains('is-away')).toBe(false);

    // Starting dictation in another field starts fresh and never pastes the previous field's text.
    click('#create-task');
    const title = element<HTMLInputElement>('#field-title');
    laidOut(title); title.focus();
    // Pressing the microphone button starts dictation in the field without taking its focus. A modal dialog makes everything
    // outside it inert, so the button and the panel move into the dialog holding the field.
    expect(micButton.open).toBe(true);
    expect(element('#voice-button').parentElement).toBe(element('#modal'));
    const press = new window.MouseEvent('mousedown', { bubbles: true, cancelable: true });
    element('#voice-button').dispatchEvent(press as unknown as Event);
    expect(press.defaultPrevented).toBe(true);
    click('#voice-button');
    await wait(() => expect(sockets).toHaveLength(2));
    expect(window.document.activeElement).toBe(title);
    expect(micButton.open).toBe(false);
    expect(panel.parentElement).toBe(element('#modal'));
    sockets[1]!.onmessage?.({ data: JSON.stringify({ type: 'ready' }) });
    sockets[1]!.onmessage?.({ data: JSON.stringify({ type: 'transcript', text: 'Yeni başlık', final: true }) });
    expect(title.value).toBe('Yeni başlık');
    title.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }) as unknown as Event);
    expect(title.value).toBe('Yeni başlık');

    // Shift + Enter leaves dictation running; Enter types what was heard, closes at once and still reaches the field.
    const shortcut = () => title.dispatchEvent(new window.KeyboardEvent('keydown', { code: 'KeyM', key: 'M', ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }) as unknown as Event);
    shortcut();
    await wait(() => expect(sockets).toHaveLength(3));
    sockets[2]!.onmessage?.({ data: JSON.stringify({ type: 'ready' }) });
    title.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, bubbles: true, cancelable: true }) as unknown as Event);
    expect(panel.dataset.state).toBe('listening');
    sockets[2]!.onmessage?.({ data: JSON.stringify({ type: 'transcript', text: 'son kelimeler', final: false }) });
    let enterReached = false;
    title.addEventListener('keydown', event => { if ((event as KeyboardEvent).key === 'Enter') enterReached = true; }, { once: true });
    title.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }) as unknown as Event);
    expect(title.value).toBe('Yeni başlık son kelimeler');
    expect(panel.dataset.state).toBeUndefined();
    expect(enterReached).toBe(true);
  });
  it('applies the global provider to inherited tasks, new profiles and template clones without pinning an edited inherited task', async () => {
    await createProject(); await createTask('Inherited task');
    const task=server.service.snapshot().tasks[0]!;
    click('#settings-button');input('#field-defaultProvider','opencode');submit('#settings-form');
    await wait(()=>expect(server.service.snapshot().settings.defaultProvider).toBe('opencode'));
    await wait(()=>expect(element('#modal').hasAttribute('open')).toBe(false));
    expect(server.service.task(task.id).provider).toBe('opencode');
    // The detail panel names the inherited provider from the renderer's settings, which arrive after the server saves them.
    await wait(()=>expect(window.eval('state.settings.defaultProvider')).toBe('opencode'));click('[data-project]');
    click(`[data-open-task="${task.id}"]`);click('[data-detail-tab="info"]');
    expect(element<HTMLSelectElement>('#info-provider').value).toBe('');
    expect(element('#info-provider option[value=""]').textContent).toContain('OpenCode');
    commit('#info-title','Still inherited');
    await wait(()=>expect(server.service.task(task.id).title).toBe('Still inherited'));
    expect(server.service.task(task.id).providerOverride).toBeUndefined();
    await wait(()=>expect(element('#modal').hasAttribute('open')).toBe(false));
    click('#agents-nav');click('#create-task');
    expect(element<HTMLSelectElement>('#field-provider').value).toBe('opencode');
    expect(element<HTMLSelectElement>('#field-terminalMode').value).toBe('stream');
    click('#close-modal');click('[data-agent-library="templates"]');
    await wait(()=>expect(window.document.querySelectorAll('.template-card').length).toBeGreaterThan(0));
    click('[data-preview-template]');click('#clone-agent-template');
    expect(element<HTMLSelectElement>('#field-provider').value).toBe('opencode');
  });
  it('saves provider CLI arguments one per line, preserves argv boundaries, and restores independent values on the settings page', async () => {
    const update=vi.spyOn(server.service,'updateSettings');click('#settings-button');click('#settings-tab-providers');
    expect(element<HTMLTextAreaElement>('#provider-args-codex').value).toBe('');expect(element<HTMLTextAreaElement>('#provider-args-codex').placeholder).toBe('--yolo');expect(element('[data-provider-args="codex"]').hasAttribute('open')).toBe(true);expect(element('[data-provider-args="claude"]').hasAttribute('open')).toBe(false);
    edit('#provider-args-codex','--yolo\n\n--config\nmodel_reasoning_effort="high"\n--model\n value with spaces \n   ');edit('#provider-args-claude','--verbose');edit('#provider-args-opencode','--log-level\nDEBUG');edit('#provider-args-copilot','--reasoning-effort\nhigh');click('#settings-tab-general');edit('#field-maxConcurrent','5');edit('#field-auditRetentionDays','90');click('#settings-tab-git');edit('#field-autoSyncSeconds','0');
    expect(element('#settings-save-status').textContent).toBe('Kaydedilmemiş değişiklikler var');expect(element('#settings-tab-providers').classList.contains('has-changes')).toBe(true);submit('#settings-form');
    const expected={codex:['--yolo','--config','model_reasoning_effort="high"','--model',' value with spaces '],claude:['--verbose'],opencode:['--log-level','DEBUG'],agy:[],copilot:['--reasoning-effort','high']};
    await wait(()=>expect(server.service.snapshot().settings).toMatchObject({providerArgs:expected,maxConcurrent:5,autoSyncSeconds:0,auditRetentionDays:90}));expect(update).toHaveBeenCalledWith(expect.objectContaining({providerArgs:expected}));expect(server.service.snapshot().runs).toHaveLength(0);expect(server.service.snapshot().tasks).toHaveLength(0);
    await wait(()=>expect(element('#settings-save-status').textContent).toBe('Kaydedildi'));click('#overview-nav');click('#settings-button');click('#settings-tab-providers');expect(element<HTMLTextAreaElement>('#provider-args-codex').value).toBe(expected.codex.join('\n'));expect(element<HTMLTextAreaElement>('#provider-args-claude').value).toBe('--verbose');expect(element<HTMLTextAreaElement>('#provider-args-opencode').value).toBe('--log-level\nDEBUG');click('#settings-tab-general');expect(element<HTMLInputElement>('#field-maxConcurrent').value).toBe('5');
    click('#settings-tab-providers');input('#provider-args-claude','');submit('#settings-form');await wait(()=>expect(server.service.snapshot().settings).toMatchObject({providerArgs:{...expected,claude:[]}}));
    await closeWindow(window, pageIdle);await mountRenderer();click('#settings-button');click('#settings-tab-providers');expect(element<HTMLTextAreaElement>('#provider-args-codex').value).toBe(expected.codex.join('\n'));expect(element<HTMLTextAreaElement>('#provider-args-claude').value).toBe('');expect(server.service.snapshot().runs).toHaveLength(0);
  });
  it('keeps provider CLI argument drafts on client or server validation errors', async () => {
    const update=vi.spyOn(server.service,'updateSettings');click('#settings-button');click('#settings-tab-providers');edit('#provider-args-codex',Array.from({length:65},()=> '--yolo').join('\n'));edit('#provider-args-claude','--verbose');submit('#settings-form');await wait(()=>expect(element('#settings-save-status').textContent).toContain('en fazla 64'));expect(update).not.toHaveBeenCalled();expect(element<HTMLTextAreaElement>('#provider-args-claude').value).toBe('--verbose');
    edit('#provider-args-codex','--resume\noriginal-session');submit('#settings-form');await wait(()=>expect(update).toHaveBeenCalledTimes(1));await wait(()=>expect(element('#settings-save-status').textContent).toMatch(/resume|session|reserved/i));expect(element('#settings-save-status').dataset.state).toBe('error');expect(element<HTMLTextAreaElement>('#provider-args-codex').value).toBe('--resume\noriginal-session');expect(element<HTMLTextAreaElement>('#provider-args-claude').value).toBe('--verbose');expect(element<HTMLButtonElement>('#settings-save').disabled).toBe(false);expect(server.service.snapshot().runs).toHaveLength(0);
  });
  it('names the header Settings button, hosts the language selector and returns to the previous screen', async () => {
    expect(element('#settings-button').getAttribute('aria-label')).toBe('Ayarlar');expect(window.document.querySelector('.topbar-right #settings-button')).not.toBeNull();expect(element('#running-label').textContent).toMatch(/^\d+\/\d+ agent çalışıyor$/);expect(window.document.querySelector('.sidebar #language-select')).toBeNull();
    click('#dashboard-nav');click('#settings-button');click('#settings-tab-general');
    expect(element<HTMLSelectElement>('#settings-page #language-select').value).toBe('tr');expect(element('#settings-back').textContent).toContain('Geri');
    click('#settings-back');expect(window.document.querySelector('#settings-page')).toBeNull();expect(element('#dashboard-nav').classList.contains('active')).toBe(true);expect(element('#settings-button').classList.contains('active')).toBe(false);
  });
  it('switches GPU terminal rendering from the appearance settings at once and follows the saved server setting', async () => {
    const terminals = (window as unknown as { AIWSTerminal: { setGpu: (enabled: boolean) => void; gpuLimit: number } }).AIWSTerminal, setGpu = vi.spyOn(terminals, 'setGpu');
    click('#settings-button');click('#settings-tab-general');click('[data-settings-subtab="appearance"]');
    const toggle = element<HTMLInputElement>('#settings-terminal-gpu');
    expect(toggle.checked).toBe(true);expect(toggle.closest('[data-settings-subpanel]')?.hasAttribute('hidden')).toBe(false);
    expect(element('label[for="settings-terminal-gpu"]').textContent).toBe('Terminalleri GPU ile çiz');
    expect(element('#settings-terminal-gpu-hint').textContent).toContain(`Görünen en fazla ${terminals.gpuLimit} terminal GPU kullanır`);
    toggle.checked = false; toggle.dispatchEvent(new window.Event('change', { bubbles: true }) as unknown as Event);
    expect(setGpu).toHaveBeenLastCalledWith(false);
    await wait(() => expect(server.service.snapshot().settings.terminalGpu).toBe(false));
    // The switch does not wait for the save bar.
    expect(element('.settings-savebar').dataset.state).toBe('clean');
    // A change made in another window reaches this one through the server.
    server.service.updateSettings({ terminalGpu: true });
    await wait(() => expect(toggle.checked).toBe(true));
    expect(setGpu).toHaveBeenLastCalledWith(true);
  });
  it('opens work settings as a page with keyboard tabs, detects providers, and persists added providers, the default and custom providers', async () => {
    await createProject();click('#settings-button');
    expect(element('#modal').hasAttribute('open')).toBe(false);expect(element('#settings-button').classList.contains('active')).toBe(true);expect(element('#settings-button').getAttribute('aria-current')).toBe('page');expect(element('#breadcrumb-project').textContent).toBe('Ayarlar');expect(element('#board-toolbar').hidden).toBe(true);expect(element('#create-task').hidden).toBe(true);
    expect(element('[role="tablist"].settings-tabs').getAttribute('aria-label')).toBe('Çalışma ayarları bölümleri');expect(element('#settings-tab-general').getAttribute('aria-selected')).toBe('true');expect(element('#settings-panel').getAttribute('role')).toBe('tabpanel');expect(element('#settings-panel').getAttribute('aria-labelledby')).toBe('settings-tab-general');expect(element('#settings-tab-providers').getAttribute('tabindex')).toBe('-1');
    expect([...window.document.querySelectorAll('#settings-panel [data-settings-subtab]')].map(tab=>tab.textContent)).toEqual(['Sistem','Görünüm','Denetim kaydı']);expect(element('#settings-subpanel-work-general-system').hidden).toBe(false);expect(element<HTMLInputElement>('#field-auditRetentionDays').value).toBe('365');expect(element('#settings-subpanel-work-general-audit [data-open-audit-log]')).not.toBeNull();expect(element('#settings-subpanel-work-general-appearance').hidden).toBe(true);
    element('#settings-subtab-work-general-system').focus();element('#settings-subtab-work-general-system').dispatchEvent(new window.KeyboardEvent('keydown',{key:'ArrowRight',bubbles:true,cancelable:true}) as unknown as Event);
    expect(element('#settings-subtab-work-general-appearance').getAttribute('aria-selected')).toBe('true');expect(window.document.activeElement?.id).toBe('settings-subtab-work-general-appearance');expect(element('#settings-subpanel-work-general-appearance').hidden).toBe(false);expect(element('#settings-subpanel-work-general-system').hidden).toBe(true);expect(JSON.parse(window.localStorage.getItem('aiws.settings-subtabs')||'{}')['work-general']).toBe('appearance');
    click('#settings-subtab-work-general-system');expect(element('#settings-subpanel-work-general-system').hidden).toBe(false);
    element('#settings-tab-general').focus();element('#settings-tab-general').dispatchEvent(new window.KeyboardEvent('keydown',{key:'ArrowRight',bubbles:true,cancelable:true}) as unknown as Event);
    expect(element('#settings-tab-providers').getAttribute('aria-selected')).toBe('true');expect(window.document.activeElement?.id).toBe('settings-tab-providers');expect(window.localStorage.getItem('aiws.settings-tab')).toBe('providers');
    element('#settings-tab-providers').dispatchEvent(new window.KeyboardEvent('keydown',{key:'End',bubbles:true,cancelable:true}) as unknown as Event);expect(element('#settings-tab-plugins').getAttribute('aria-selected')).toBe('true');
    element('#settings-tab-plugins').dispatchEvent(new window.KeyboardEvent('keydown',{key:'ArrowRight',bubbles:true,cancelable:true}) as unknown as Event);expect(element('#settings-tab-general').getAttribute('aria-selected')).toBe('true');
    click('#settings-tab-providers');
    await wait(()=>expect(element('[data-provider-detect="codex"]').textContent).toContain('Kurulu · codex-cli 9.9.9'));expect(element('[data-provider-detect="claude"]').textContent).toContain('PATH üzerinde bulunamadı');expect(element('#provider-detect-summary').textContent).toContain('1/5 sağlayıcı bulundu');
    expect(element<HTMLButtonElement>('#provider-remove-codex').disabled).toBe(true);
    // Unsaved edits survive a server push that changes other settings.
    edit('#provider-args-agy','--model\ngemini');server.service.updateSettings({maxConcurrent:7});await wait(()=>expect(element('#settings-save-status').textContent).toBe('Kaydedilmemiş değişiklikler var'));await new Promise(resolve=>setTimeout(resolve,100));expect(element<HTMLTextAreaElement>('#provider-args-agy').value).toBe('--model\ngemini');
    click('#provider-default-claude');expect(element('[data-provider-card="claude"] .default-badge')).not.toBeNull();expect(element<HTMLButtonElement>('#provider-remove-codex').disabled).toBe(false);expect(element<HTMLButtonElement>('#provider-remove-claude').disabled).toBe(true);
    // Removing a provider takes its card away; the Add provider menu offers it again.
    click('#provider-remove-codex');expect(window.document.querySelector('[data-provider-card="codex"]')).toBeNull();expect(window.document.activeElement?.id).toBe('add-provider');
    const menuItem=(label:string)=>[...window.document.querySelectorAll<HTMLElement>('.file-context-menu [role="menuitem"]')].find(item=>item.textContent===label)!;
    click('#provider-remove-copilot');click('#add-provider');expect([...window.document.querySelectorAll('.file-context-menu [role="menuitem"]')].map(item=>item.textContent)).toEqual(['Codex','GitHub Copilot','Yeni özel sağlayıcı…']);
    click('.file-context-menu [data-menu-index="1"]');expect(window.document.querySelector('.file-context-menu')).toBeNull();expect(element('[data-provider-card="copilot"]')).not.toBeNull();expect(window.document.activeElement?.id).toBe('provider-remove-copilot');
    expect(element('#provider-auto-claude-hint').textContent).toContain('--permission-mode auto');const autoToggle=element<HTMLInputElement>('#provider-auto-claude');expect(autoToggle.checked).toBe(false);autoToggle.checked=true;autoToggle.dispatchEvent(new window.Event('change',{bubbles:true}) as unknown as Event);
    // A custom provider is defined from the same menu and added with it; it has no switch of its own.
    click('#add-provider');menuItem('Yeni özel sağlayıcı…').click();expect(window.document.activeElement?.id).toBe('custom-provider-0-name');expect(window.document.querySelector('#custom-provider-0-enabled')).toBeNull();edit('#custom-provider-0-name','Echo agent');edit('#custom-provider-0-executable',process.execPath);edit('#custom-provider-0-args','-e\nprocess.stdin.pipe(process.stdout)');expect(element('#custom-provider-0-title').textContent).toBe('Echo agent');
    // Provider cards, icons, auto-mode flags and the board filter all come from the server's provider registry.
    expect([...window.document.querySelectorAll<HTMLElement>('[data-provider-card]')].map(card=>card.dataset.providerCard)).toEqual(['claude','opencode','agy','copilot']);
    expect(element<HTMLImageElement>('[data-provider-card="copilot"] .provider-icon img').getAttribute('src')).toBe('/icons/copilot.svg');expect(element('#provider-auto-copilot-hint').textContent).toContain('--allow-all');
    expect([...window.document.querySelectorAll<HTMLOptionElement>('#provider-filter option')].map(option=>option.value)).toEqual(['','codex','claude','opencode','agy','copilot','command']);
    click('#settings-tab-general');expect([...window.document.querySelectorAll<HTMLOptionElement>('#field-defaultProvider option')].map(option=>option.value)).toEqual(['claude','opencode','agy','copilot']);expect(element<HTMLSelectElement>('#field-defaultProvider').value).toBe('claude');expect(element<HTMLInputElement>('#field-maxConcurrent').value).toBe('3');
    submit('#settings-form');
    await wait(()=>expect(server.service.snapshot().settings).toMatchObject({defaultProvider:'claude',addedProviders:['claude','opencode','agy','copilot','echo-agent'],autoModeProviders:['claude'],maxConcurrent:3,providerArgs:{agy:['--model','gemini']},customProviders:[{id:'echo-agent',name:'Echo agent',executable:process.execPath,args:['-e','process.stdin.pipe(process.stdout)']}]}));
    await wait(()=>expect(element('#settings-save-status').textContent).toBe('Kaydedildi'));expect(element('#settings-discard').hidden).toBe(true);expect(element<HTMLButtonElement>('#settings-save').disabled).toBe(true);
    click('[data-project]');click('#create-task');const options=[...window.document.querySelectorAll<HTMLOptionElement>('#field-provider option')].map(option=>option.value);expect(options).not.toContain('codex');expect(window.document.querySelector('#field-model-menu [data-provider-value="codex"]')).toBeNull();expect(options).toContain('custom:echo-agent');
    input('#field-title','Custom provider task');input('#field-provider','custom:echo-agent');submit('#modal form');
    await wait(()=>expect(server.service.snapshot().tasks.find(task=>task.title==='Custom provider task')).toMatchObject({provider:'command',command:{executable:process.execPath,args:['-e','process.stdin.pipe(process.stdout)']}}));
    expect(()=>server.service.createTask({projectId:server.service.snapshot().projects[0]!.id,title:'Not added',provider:'codex'})).toThrow('not added');
    await wait(()=>expect(element('#modal').hasAttribute('open')).toBe(false));click('#settings-button');click('#settings-tab-providers');edit('#provider-args-claude','--verbose');click('#settings-discard');expect(element<HTMLTextAreaElement>('#provider-args-claude').value).toBe('');expect(element('#settings-save-status').textContent).toBe('Tüm değişiklikler kaydedildi');
    // Removing a custom provider keeps its definition in the Add provider menu; adding it back restores the card.
    click('#custom-provider-0-remove');expect(window.document.querySelector('[data-custom-card]')).toBeNull();expect(window.document.activeElement?.id).toBe('add-provider');
    click('#add-provider');expect([...window.document.querySelectorAll('.file-context-menu [role="menuitem"]')].map(item=>item.textContent)).toEqual(['Codex','Echo agent · özel','Yeni özel sağlayıcı…']);
    menuItem('Echo agent · özel').click();expect(element('#custom-provider-0-name')).not.toBeNull();expect(window.document.activeElement?.id).toBe('custom-provider-0-remove');
    click('#custom-provider-0-remove');submit('#settings-form');
    await wait(()=>expect(server.service.snapshot().settings).toMatchObject({addedProviders:['claude','opencode','agy','copilot'],customProviders:[{id:'echo-agent'}]}));await wait(()=>expect(element('#settings-save-status').textContent).toBe('Kaydedildi'));
    // Deleting it drops the definition.
    click('#add-provider');menuItem('Echo agent · özel').click();click('#custom-provider-0-delete');submit('#settings-form');
    await wait(()=>expect(server.service.snapshot().settings).toMatchObject({addedProviders:['claude','opencode','agy','copilot'],customProviders:[]}));
  });
  it('saves GitHub connection and custom status mappings without contacting GitHub', async () => {
    server.service.updateSettings({ autoSyncSeconds: 0 });
    await createProject();
    click('#project-tab-settings'); click('#settings-tab-git'); click('#settings-subtab-project-git-code-host-github');
    expect(element('[data-code-host-status="github"]').textContent).toContain('Yerel proje');
    (element('#settings-github-enabled') as HTMLInputElement).checked = true;
    element('#settings-github-enabled').dispatchEvent(new window.Event('change', { bubbles: true }) as unknown as Event);
    input('#settings-field-repository', 'qa-owner/qa-repo'); input('#settings-field-owner', 'qa-owner'); input('#settings-field-number', '7');
    input('#settings-field-statusField', 'Workflow'); input('#settings-field-statuses', '{"backlog":"Todo","running":"Doing"}'); submit('#project-settings-form');
    await wait(() => expect(server.service.snapshot().projects[0]?.connection?.statusField).toBe('Workflow'));
    expect(server.service.snapshot().projects[0]?.connection?.statuses).toEqual({ backlog: 'Todo', running: 'Doing' });
    expect(element('#sync-status').textContent).toBe('İlk eşitleme bekleniyor');
    await wait(() => expect(element('#sync-button').hidden).toBe(false));
    await wait(() => expect(element('[data-code-host-status="github"]').textContent).toContain('GitHub · qa-owner/qa-repo'));expect(element('[data-code-host-status="github"]').textContent).toContain('qa-owner · #7');
    expect((element('#settings-field-statuses') as HTMLTextAreaElement).value).toContain('Doing');
    // Repository claims are off by default: no owner row and no takeover.
    expect(element('[data-code-host-status="github"]').textContent).not.toContain('Sahip kontrol merkezi');
    expect(element('[data-code-host-take-over]').hidden).toBe(true);
    const claims = new Map([['qa-owner/qa-repo', 'payments-controller']]);
    const read = vi.spyOn(ControlGitHub.prototype, 'repositoryClaim').mockImplementation(async (repository) => claims.get(repository) ?? null);
    const takeOver = vi.spyOn(ControlGitHub.prototype, 'takeOverRepository').mockImplementation(async (repository, controller) => { claims.set(repository, controller); });
    // A system administrator turns them on in Settings → Git; the connected project's claim is checked at once, and another control center's claim stops the work and offers a takeover.
    click('#settings-button'); click('[data-settings-tab="git"]'); click('#settings-subtab-work-git-code-hosts');
    const claimsSwitch = element<HTMLInputElement>('#field-controllerClaims');
    expect(claimsSwitch.checked).toBe(false); expect(element('label[for="field-controllerClaims"]').textContent).toBe('Depo sahipliği (birden çok kontrol merkezi)');
    claimsSwitch.checked = true; claimsSwitch.dispatchEvent(new window.Event('change', { bubbles: true }) as unknown as Event);
    submit('#settings-form'); await wait(() => expect(server.service.snapshot().settings.controllerClaims).toBe(true));
    await wait(() => expect(read).toHaveBeenCalledWith('qa-owner/qa-repo'));
    const project = server.service.snapshot().projects[0]!;
    await wait(() => expect(server.service.snapshot().projectClaims?.[project.id]).toMatchObject({ owner: 'payments-controller', own: false }));
    click(`[data-project="${project.id}"]`); click('#project-tab-settings'); click('#settings-tab-git'); click('#settings-subtab-project-git-code-host-github');
    await wait(() => expect(element('[data-code-host-status="github"]').textContent).toContain('Başka bir kontrol merkezi (payments-controller)'));
    expect(element('[data-code-host-take-over]').hidden).toBe(false);
    click('[data-code-host-take-over]'); await confirmDialog();
    const controller = server.service.snapshot().controllerId!;
    await wait(() => expect(takeOver).toHaveBeenCalledWith('qa-owner/qa-repo', controller));
    await wait(() => expect(element('[data-code-host-status="github"]').textContent).toContain(`Bu kontrol merkezi (${controller})`));
    expect(element('[data-code-host-take-over]').hidden).toBe(true);
    click('#project-tab-board');
  });
  it('creates reusable agent instructions and skills in UI and executes the inherited frozen configuration', async () => {
    await withLibrary();
    click('#skills-nav'); click('#create-task'); input('#field-name', 'API review'); input('#field-description', 'Check contracts');
    input('#field-content', '# API review\nAlways verify compatibility.');
    click('#add-text-resource'); input('#skill-files input', 'references/checklist.md'); input('#skill-files textarea', 'Check response shape.'); submit('#modal form');
    await wait(() => expect(server.service.snapshot().skills).toHaveLength(1));
    const skill = server.service.snapshot().skills[0]!;
    await wait(() => expect(window.document.querySelector(`[data-edit-skill="${skill.id}"]`)).not.toBeNull());
    click('#agents-nav'); click('#create-task'); input('#field-name', 'Backend specialist'); input('#field-description', 'Owns API changes');
    input('#field-provider', 'command'); element('#field-provider').dispatchEvent(new window.Event('change', { bubbles: true }) as unknown as Event);
    input('#field-model', 'profile-model'); input('#field-executable', process.execPath);
    const script = 'const fs=require("fs"),path=require("path");let prompt="";process.stdin.on("data",v=>prompt+=v);process.stdin.on("end",()=>{const root=process.env.AIWS_SKILLS_DIR;const id=fs.readdirSync(root)[0];console.log(JSON.stringify({prompt,agent:process.env.AIWS_AGENT_ID,resource:fs.readFileSync(path.join(root,id,"references/checklist.md"),"utf8")}))})';
    input('#field-args', JSON.stringify(['-e', script])); input('#field-instructions', 'Inspect first, then change.'); input('#field-context', 'The API supports v1 clients.');
    (element(`input[name="skillIds"][value="${skill.id}"]`) as HTMLInputElement).checked = true; submit('#modal form');
    await wait(() => expect(server.service.snapshot().agents).toHaveLength(1));
    const agent = server.service.snapshot().agents[0]!;
    await createProject(); click('#create-task'); input('#field-title', 'Use the reusable profile'); input('#field-agentId', agent.id);
    element('#field-agentId').dispatchEvent(new window.Event('change', { bubbles: true }) as unknown as Event);
    expect((element('#field-provider') as HTMLSelectElement).value).toBe('');
    expect((element('#field-model') as HTMLInputElement).value).toBe('');
    (element(`input[name="skillIds"][value="${skill.id}"]`) as HTMLInputElement).checked = true;
    submit('#modal form');
    await wait(() => expect(server.service.snapshot().tasks).toHaveLength(1));
    const task = server.service.snapshot().tasks[0]!;
    expect(task.providerOverride).toBeUndefined(); expect(task.modelOverride).toBeUndefined(); expect(task.provider).toBe('command');
    await wait(()=>expect(element('#modal').hasAttribute('open')).toBe(false));click(`[data-open-task="${task.id}"]`);
    server.service.startTask(server.service.snapshot().tasks[0]!.id);
    await wait(() => expect(server.service.snapshot().runs[0]?.status).toBe('completed'));
    const run = server.service.snapshot().runs[0]!;
    expect(run.executionSnapshot).toMatchObject({ provider: 'command', model: 'profile-model', instructions: 'Inspect first, then change.', context: 'The API supports v1 clients.', agent: { id: agent.id, revision: 1 } });
    expect(run.executionSnapshot?.skills.map(value => value.id)).toEqual([skill.id]);
    const output = server.service.snapshot().events.filter(value => value.type === 'stdout').map(value => value.message).join('');
    expect(output).toContain('Inspect first, then change.'); expect(output).toContain('The API supports v1 clients.'); expect(output).toContain('Always verify compatibility.'); expect(output).toContain('Check response shape.');
        click('#agents-nav'); click(`[data-edit-agent="${agent.id}"]`); input('#field-instructions', 'New instructions for future runs.'); submit('#modal form');
    await wait(() => expect(server.service.snapshot().agents[0]?.revision).toBe(2));
    expect(server.service.snapshot().runs[0]?.executionSnapshot?.instructions).toBe('Inspect first, then change.');
    click(`[data-project="${task.projectId}"]`); click(`[data-open-task="${task.id}"]`);
    expect(element('[data-detail-tab="console"]').getAttribute('aria-selected')).toBe('true');click('[data-detail-tab="info"]');
    expect(window.document.querySelector('.snapshot-details')).toBeNull();
  });
  it('lists the claude-swap accounts in the terminal menu only when there are several and follows changes', async () => {
    const accounts=aiProviders.require('claude').accounts!,account=(id:string,label:string,active:boolean)=>({id,email:`${label}@example.com`,label,active,disabled:false,status:'ok',short:null,weekly:null,updatedAt:null});
    const tool={name:'claude-swap',command:'cswap',url:'',installed:true,installer:'uv' as const},listing=(...items:ReturnType<typeof account>[])=>({tool,checkedAt:new Date().toISOString(),accounts:items}) as unknown as ProviderAccountsStatus;
    const status=vi.spyOn(accounts,'status').mockResolvedValue(listing(account('1','main',true)));
    vi.spyOn(server.service.projectTerminals,'agents').mockResolvedValue([{provider:'claude',label:'Claude Code',available:true,path:'claude'},{provider:'codex',label:'Codex',available:true,path:'codex'}]);
    await createProject();click('#project-tab-terminal');
    const items=()=>[...window.document.querySelectorAll<HTMLElement>('[data-terminal-menu-list] [data-terminal-open^="agent:"],[data-terminal-menu-list] [data-terminal-open^="login:"]')].map(item=>item.dataset.terminalOpen);
    click('[data-terminal-menu]');
    await wait(()=>expect(items()).toEqual(expect.arrayContaining(['agent:claude','agent:codex'])));
    await wait(()=>expect(status).toHaveBeenCalled());
    expect(items().filter(item=>item!.startsWith('agent:claude'))).toEqual(['agent:claude']);expect(items().some(item=>item!.startsWith('login:'))).toBe(false);
    click('[data-terminal-menu]');
    // An account added in claude-swap shows up the next time the menu opens.
    status.mockResolvedValue(listing(account('1','main',true),account('2','work',false),account('3','side',false)));
    click('[data-terminal-menu]');
    await wait(()=>expect(items().filter(item=>item!.startsWith('agent:claude'))).toEqual(['agent:claude','agent:claude:2','agent:claude:3']));
    expect(items().filter(item=>item!.startsWith('agent:codex'))).toEqual(['agent:codex']);expect(items().some(item=>item!.startsWith('login:'))).toBe(false);
    click('[data-terminal-menu]');
    // A removed account disappears again.
    status.mockResolvedValue(listing(account('1','main',true),account('3','side',false)));
    click('[data-terminal-menu]');
    await wait(()=>expect(items().filter(item=>item!.startsWith('agent:claude'))).toEqual(['agent:claude','agent:claude:3']));
  });
  it('manages Claude Code accounts in work settings, assigns one to a task and opens a terminal as it', async () => {
    const accounts=aiProviders.require('claude').accounts!,window5h=(usedPercent:number)=>({usedPercent,resetsAt:null,windowMinutes:300}),weekly=(usedPercent:number)=>({usedPercent,resetsAt:null,windowMinutes:10080});
    const listed:ProviderAccountsStatus={tool:{name:'claude-swap',command:'cswap',url:'https://github.com/realiti4/claude-swap',installed:true,installer:'uv'},checkedAt:new Date().toISOString(),accounts:[
      {id:'1',email:'a@example.com',label:'a@example.com',active:true,disabled:false,status:'ok',short:window5h(20),weekly:weekly(30),updatedAt:null},
      {id:'2',email:'b@example.com',label:'work',alias:'work',active:false,disabled:false,status:'relogin_required',short:window5h(85),weekly:weekly(40),updatedAt:null}]};
    vi.spyOn(accounts,'status').mockResolvedValue(listed);const addCurrent=vi.spyOn(accounts,'addCurrent').mockResolvedValue(listed);
    const remove=vi.spyOn(accounts,'remove').mockResolvedValue({...listed,accounts:[listed.accounts[0]!]});
    await createProject();const project=server.service.snapshot().projects.find(item=>item.name==='Renderer QA')!;
    click('#settings-button');click('#settings-tab-providers');
    await wait(()=>expect(element('[data-provider-accounts="claude"]').textContent).toContain('work'));
    expect(element('[data-provider-accounts="claude"]').textContent).toContain('claude-swap kurulu');
    expect(element('[data-account="1"]').textContent).toContain('Varsayılan giriş');expect(element('[data-account="2"]').textContent).toContain('Yeniden giriş gerekli');expect(element('[data-account="2"] [data-tone="needs"]')).not.toBeNull();
    expect(window.document.querySelectorAll('[data-provider-accounts]')).toHaveLength(1);
    click('[data-accounts-current="claude"]');await wait(()=>expect(addCurrent).toHaveBeenCalledTimes(1));
    // A task of the provider offers its accounts; choosing one saves it on the task.
    const task=server.service.createTask({projectId:project.id,title:'Run as work',provider:'claude'});
    click('#settings-back');await wait(()=>expect(element(`[data-open-task="${task.id}"]`)).not.toBeNull());
    click(`[data-open-task="${task.id}"]`);click('[data-detail-tab="info"]');
    await wait(()=>expect([...element<HTMLSelectElement>('#info-account').options].map(option=>[option.value,option.text])).toEqual([['','Varsayılan giriş'],['1','a@example.com · Varsayılan giriş'],['2','work']]));
    commit('#info-account','2');await wait(()=>expect(server.service.task(task.id).account).toBe('2'));
    // The account row opens an agent terminal as that account on the project's Terminal tab.
    const openTerminal=vi.fn(async()=>{});(window as any).openProjectTerminal=openTerminal;
    click('#settings-button');click('#settings-tab-providers');await wait(()=>expect(element('[data-accounts-terminal="claude:2"]')).not.toBeNull());
    click('[data-accounts-terminal="claude:2"]');expect(openTerminal).toHaveBeenCalledWith(project.id,{kind:'agent',provider:'claude',account:'2'});
    expect(window.localStorage.getItem(`aiws.project-tab.${project.id}`)).toBe('terminal');
    click('#settings-button');click('#settings-tab-providers');await wait(()=>expect(element('[data-accounts-login="claude"]')).not.toBeNull());
    click('[data-accounts-login="claude"]');expect(openTerminal).toHaveBeenLastCalledWith(project.id,{kind:'login',provider:'claude'});
    click('#settings-button');click('#settings-tab-providers');await wait(()=>expect(element('[data-accounts-remove="claude:2"]')).not.toBeNull());
    // Make default is claude-swap switch; the default login's own row has no such button.
    const switched=vi.spyOn(accounts,'switch').mockResolvedValue(listed);
    click('#settings-button');click('#settings-tab-providers');await wait(()=>expect(element('[data-accounts-switch="claude:2"]')).not.toBeNull());
    expect(window.document.querySelector('[data-accounts-switch="claude:1"]')).toBeNull();
    click('[data-accounts-switch="claude:2"]');await wait(()=>expect(switched).toHaveBeenCalledWith('2'));
    await wait(()=>expect(element<HTMLButtonElement>('[data-accounts-remove="claude:2"]').disabled).toBe(false));
    click('[data-accounts-remove="claude:2"]');await confirmDialog();await wait(()=>expect(remove).toHaveBeenCalledWith('2'));
    await wait(()=>expect(window.document.querySelector('[data-account="2"]')).toBeNull());
    const css=await uiStyleSource();expect(css).toContain('.provider-account-list{');
  },20000);

  it('offers Switch account on an open Claude terminal with two or more accounts and continues its session as the chosen one', async () => {
    const accounts=aiProviders.require('claude').accounts!,usage=(windowMinutes:number)=>({usedPercent:10,resetsAt:null,windowMinutes});
    const tool={name:'claude-swap',command:'cswap',url:'https://github.com/realiti4/claude-swap',installed:true,installer:'uv'};
    const row=(id:string,label:string,active:boolean)=>({id,email:`${id}@example.com`,label,active,disabled:false,status:'ok',short:usage(300),weekly:usage(10080),updatedAt:null});
    const status=vi.spyOn(accounts,'status').mockResolvedValue({tool,checkedAt:new Date().toISOString(),accounts:[row('1','main',true)]});
    vi.spyOn(accounts,'launchEnv').mockResolvedValue({});
    const bin=join(directory,'claude-bin');await mkdir(bin);const script=join(bin,'agent.cjs');
    await writeFile(script,'process.stdin.setRawMode(true);process.stdout.write("AGENT_READY\\r\\n");process.stdin.on("data",()=>{});');
    for(const name of ['claude','codex']){
      if(process.platform==='win32')await writeFile(join(bin,`${name}.cmd`),'@echo off\r\n"'+process.execPath+'" "'+script+'"\r\n');
      else await writeFile(join(bin,name),'#!/bin/sh\nexec "'+process.execPath+'" "'+script+'"\n',{mode:0o755});
    }
    const pathKey=Object.keys(process.env).find(key=>key.toLowerCase()==='path')||'PATH';vi.stubEnv(pathKey,bin+delimiter+(process.env[pathKey]||''));
    await server.service.projectTerminals.agents(true);
    await createProject();const project=server.service.snapshot().projects[0]!;
    const claude=await server.service.projectTerminals.create(project,{kind:'agent',provider:'claude'});
    const codex=await server.service.projectTerminals.create(project,{kind:'agent',provider:'codex'});
    click('#project-tab-terminal');
    await wait(()=>expect(window.document.querySelector(`[data-terminal-pane="${claude.id}"]`)).not.toBeNull());
    await wait(()=>expect(status).toHaveBeenCalled());
    // One account: nothing to switch to.
    expect(window.document.querySelector('[data-terminal-account]')).toBeNull();
    status.mockResolvedValue({tool,checkedAt:new Date().toISOString(),accounts:[row('1','main',true),row('2','work',false)]});
    void (window as any).loadProviderAccounts('claude',true);
    await wait(()=>expect(window.document.querySelector(`[data-terminal-pane="${claude.id}"] [data-terminal-account]`)).not.toBeNull());
    expect(window.document.querySelector(`[data-terminal-pane="${codex.id}"] [data-terminal-account]`)).toBeNull();
    const switchAccount=vi.spyOn(server.service.projectTerminals,'switchAccount').mockImplementation(async(_project,_id,value)=>({...server.service.projectTerminals.list(project.id).find(item=>item.id===claude.id)!,account:(value as {account:string}).account}));
    click(`[data-terminal-pane="${claude.id}"] [data-terminal-account]`);
    const menu=element('.file-context-menu.popup-menu'),options=[...menu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')];
    expect(options.map(option=>option.textContent)).toEqual(['✓ main · Varsayılan giriş','work']);expect(options[0]!.disabled).toBe(true);
    options[1]!.click();
    await wait(()=>expect(switchAccount).toHaveBeenCalledWith(project.id,claude.id,{account:'2'}));
    // The pane takes the chosen account from the answer, which arrives after the server call.
    await wait(()=>expect(window.document.body.textContent).toContain('Oturum bu hesapla devam ediyor: work'));
    // A failed switch is reported and leaves the terminal as it was.
    switchAccount.mockRejectedValueOnce(new Error('claude-swap is not installed.'));
    click(`[data-terminal-pane="${claude.id}"] [data-terminal-account]`);
    const again=[...element('.file-context-menu.popup-menu').querySelectorAll<HTMLButtonElement>('[role="menuitem"]')];
    expect(again.map(option=>option.textContent)).toEqual(['main · Varsayılan giriş','✓ work']);
    again[0]!.click();
    await wait(()=>expect(window.document.body.textContent).toContain('claude-swap is not installed.'));
    await server.service.projectTerminals.remove(project.id,claude.id);await server.service.projectTerminals.remove(project.id,codex.id);
  },30000);

  it('uninstalls claude-swap from work settings after confirming and drops its accounts everywhere', async () => {
    const accounts=aiProviders.require('claude').accounts!,usage=(windowMinutes:number)=>({usedPercent:10,resetsAt:null,windowMinutes});
    const tool={name:'claude-swap',command:'cswap',url:'https://github.com/realiti4/claude-swap',installed:true,installer:'uv'};
    const listed:ProviderAccountsStatus={tool,checkedAt:new Date().toISOString(),accounts:['1','2'].map(id=>({id,email:`${id}@example.com`,label:`${id}@example.com`,active:id==='1',disabled:false,status:'ok',short:usage(300),weekly:usage(10080),updatedAt:null}))};
    const removed:ProviderAccountsStatus={tool:{...tool,installed:false},checkedAt:listed.checkedAt,accounts:[]};
    vi.spyOn(accounts,'status').mockResolvedValue(listed);const uninstall=vi.spyOn(accounts,'uninstall').mockResolvedValue(removed);
    click('#settings-button');click('#settings-tab-providers');
    await wait(()=>expect(element('[data-accounts-uninstall="claude"]').textContent).toContain('claude-swap kaldır'));
    // Cancelling the confirmation changes nothing.
    click('[data-accounts-uninstall="claude"]');await wait(()=>expect(element('#modal').hasAttribute('open')).toBe(true));
    click('#modal button[data-action="close-modal"]');await wait(()=>expect(element('#modal').hasAttribute('open')).toBe(false));
    expect(uninstall).not.toHaveBeenCalled();expect(element('[data-account="2"]')).not.toBeNull();
    click('[data-accounts-uninstall="claude"]');await confirmDialog();await wait(()=>expect(uninstall).toHaveBeenCalledTimes(1));
    await wait(()=>expect(element('[data-accounts-install="claude"]')).not.toBeNull());
    expect(window.document.querySelector('[data-accounts-uninstall]')).toBeNull();expect(window.document.querySelector('[data-account]')).toBeNull();
    expect((window as any).providerAccountList('claude')).toEqual([]);
  },20000);

  it('imports browser SKILL.md and binary resources, edits them, and imports a server folder', async () => {
    click('#skills-nav'); click('#create-task'); input('#field-name', 'Uploaded skill');
    const markdown = new window.File(['# Uploaded instructions\nUse this skill.'], 'SKILL.md', { type: 'text/markdown' });
    Object.defineProperty(element('#skill-markdown-upload'), 'files', { value: [markdown] });
    element('#skill-markdown-upload').dispatchEvent(new window.Event('change', { bubbles: true }) as unknown as Event);
    await wait(() => expect((element('#field-content') as HTMLTextAreaElement).value).toContain('Uploaded instructions'));
    const binary = new window.File([new Uint8Array([0, 255, 1, 2])], 'asset.bin');
    Object.defineProperty(element('#skill-resources-upload'), 'files', { value: [binary] });
    element('#skill-resources-upload').dispatchEvent(new window.Event('change', { bubbles: true }) as unknown as Event);
    await wait(() => expect(window.document.querySelectorAll('[data-resource-index]')).toHaveLength(1));
    input('#skill-files input', 'assets/asset.bin'); submit('#modal form');
    await wait(() => expect(server.service.snapshot().skills).toHaveLength(1));
    const uploaded = server.service.snapshot().skills[0]!;
    expect(uploaded.files[0]).toMatchObject({ path: 'assets/asset.bin', content: 'AP8BAg==', encoding: 'base64' });
    await wait(() => expect(window.document.querySelector(`[data-edit-skill="${uploaded.id}"]`)).not.toBeNull());
    click(`[data-edit-skill="${uploaded.id}"]`); input('#field-content', '# Revised instructions'); submit('#modal form');
    await wait(() => expect(server.service.snapshot().skills[0]?.revision).toBe(2));
    const source = join(directory, 'importable-skill'); await mkdir(join(source, 'references'), { recursive: true });
    await writeFile(join(source, 'SKILL.md'), '# Server skill\nRead the reference.'); await writeFile(join(source, 'references', 'guide.txt'), 'server resource');
    click('[data-action="import-skill-folder"]'); input('#field-directory', source); input('#field-name', 'Server imported'); submit('#modal form');
    await wait(() => expect(server.service.snapshot().skills).toHaveLength(2));
    expect(server.service.snapshot().skills[1]?.files[0]?.path).toBe('references/guide.txt');
    const imported = server.service.snapshot().skills[1]!;
    await wait(() => expect(window.document.querySelector(`[data-edit-skill="${imported.id}"]`)).not.toBeNull());
    click(`[data-edit-skill="${imported.id}"]`); click(`[data-delete-skill="${imported.id}"]`); submit('#modal form');
    await wait(() => expect(server.service.snapshot().skills).toHaveLength(1));
  });
  it('lists discovered global and project skills by scope and shares, overwrites, removes and imports them', async () => {
    await mkdir(join(directory, 'claude-history', 'skills', 'alpha'), { recursive: true });
    await writeFile(join(directory, 'claude-history', 'skills', 'alpha', 'SKILL.md'), '---\nname: alpha\ndescription: Global helper\n---\n# Alpha');
    await mkdir(join(directory, '.claude', 'skills', 'delta', 'references'), { recursive: true });
    await writeFile(join(directory, '.claude', 'skills', 'delta', 'SKILL.md'), '---\nname: Delta review\ndescription: Project review checklist\n---\n# Delta');
    await writeFile(join(directory, '.claude', 'skills', 'delta', 'references', 'list.md'), 'check');
    await createProject();
    const otherPath = join(directory, 'other-project'); await mkdir(otherPath);
    const other = server.service.createProject({ name: 'Other app', repositoryPath: otherPath });
    click('#skills-nav');
    await wait(() => expect(window.document.querySelector('[data-skill-key="delta"]')).not.toBeNull());
    const headers = [...window.document.querySelectorAll('.skill-matrix thead th')].map((cell) => cell.textContent);
    expect(headers).toEqual(expect.arrayContaining(['Global', 'Renderer QA', 'Other app']));
    const delta = element('[data-skill-key="delta"]'); expect(delta.textContent).toContain('Delta review'); expect(delta.textContent).toContain('Project review checklist'); expect(delta.textContent).toContain('Proje');
    expect(element('[data-skill-key="alpha"]').textContent).toContain('Global');
    expect(window.document.querySelector('[data-action="import-skill-folder"]')).not.toBeNull();
    // Share into the other project's Codex folder.
    click('[data-share-skill="delta"]'); assertModalShell();
    const target = `project:${other.id}:codex`;
    (element(`#skill-share-targets input[value="${target}"]`) as HTMLInputElement).checked = true; submit('#modal form');
    const copied = join(otherPath, '.codex', 'skills', 'delta');
    await wait(() => expect(server.service.snapshot().projects).toHaveLength(2));
    await vi.waitFor(async () => expect(await readFile(join(copied, 'references', 'list.md'), 'utf8')).toBe('check'), { timeout: 10_000, interval: 25 });
    await wait(() => expect(element('[data-skill-key="delta"]').querySelectorAll('.skill-chip')).toHaveLength(2));
    // A locally different copy is protected until the user ticks "Üzerine yaz".
    await writeFile(join(copied, 'SKILL.md'), 'edited locally');
    click('[data-skill-discovery="refresh"]');
    await wait(() => expect(element('[data-skill-key="delta"]').textContent).toContain('Farklı sürümler'));
    click('[data-share-skill="delta"]');
    expect(element(`#skill-share-targets input[value="${target}"]`).closest('.skill-share-target')?.textContent).toContain('Kurulu · farklı');
    (element(`#skill-share-targets input[value="${target}"]`) as HTMLInputElement).checked = true; submit('#modal form');
    await wait(() => expect(element('#skill-share-conflicts').hidden).toBe(false));
    expect(element('#skill-share-conflicts').textContent).toContain('SKILL.md'); expect(element('#modal .form-error').textContent).toContain('Hiçbir şey kopyalanmadı');
    expect(await readFile(join(copied, 'SKILL.md'), 'utf8')).toBe('edited locally');
    (element(`#skill-share-conflicts input[name="overwrite"][value="${target}"]`) as HTMLInputElement).checked = true; submit('#modal form');
    await vi.waitFor(async () => expect(await readFile(join(copied, 'SKILL.md'), 'utf8')).toContain('Delta review'), { timeout: 10_000, interval: 25 });
    await wait(() => expect(element('[data-skill-key="delta"]').textContent).not.toContain('Farklı sürümler'));
    // Remove the shared copy again from the share dialog.
    click('[data-share-skill="delta"]'); click(`[data-remove-discovered="${target}/delta"]`); assertModalShell(); submit('#modal form');
    await vi.waitFor(async () => expect(await readFile(join(copied, 'SKILL.md'), 'utf8').catch(() => 'missing')).toBe('missing'), { timeout: 10_000, interval: 25 });
    // One click copies a discovered skill into the AIWS catalog.
    await wait(() => expect(element('[data-skill-key="delta"]').querySelectorAll('.skill-chip')).toHaveLength(1));
    click('[data-skill-key="delta"] [data-import-discovered]');
    await wait(() => expect(server.service.snapshot().skills.map((skill) => skill.name)).toEqual(['Delta review']));
    expect(server.service.snapshot().skills[0]?.files.map((file) => file.path)).toEqual(['references/list.md']);
    await wait(() => expect(element('[data-skill-key="delta"]').textContent).toContain('Katalogda'));
  });
  it('keeps rejected skill drafts and missing-reference errors visible and protects assigned profiles', async () => {
    await withLibrary();
    click('#skills-nav'); click('#create-task'); input('#field-name', 'Draft skill'); input('#field-content', '# Keep this draft');
    click('#add-text-resource'); input('#skill-files input', '../outside.txt'); input('#skill-files textarea', 'draft resource'); submit('#modal form');
    await wait(() => expect(element('.form-error').textContent).toContain('safe relative'));
    expect((element('#field-content') as HTMLTextAreaElement).value).toBe('# Keep this draft');
    input('#skill-files input', 'references/safe.txt'); submit('#modal form');
    await wait(() => expect(server.service.snapshot().skills).toHaveLength(1));
    const skill = server.service.snapshot().skills[0]!;
    click('#agents-nav'); click('#create-task'); input('#field-name', 'Persistent profile');
    const choice = element(`input[name="skillIds"][value="${skill.id}"]`) as HTMLInputElement; choice.checked = true;
    server.service.catalog.deleteSkill(skill.id); submit('#modal form');
    await wait(() => expect(element('.form-error').textContent).toContain('Unknown skill'));
    expect((element('#field-name') as HTMLInputElement).value).toBe('Persistent profile');
    choice.checked = false; submit('#modal form');
    await wait(() => expect(server.service.snapshot().agents).toHaveLength(1));
    const agent = server.service.snapshot().agents[0]!;
    await createProject();
    server.service.createTask({ projectId: server.service.snapshot().projects[0]!.id, title: 'Assigned task', agentId: agent.id });
    click('#agents-nav'); click(`[data-edit-agent="${agent.id}"]`); click(`[data-delete-agent="${agent.id}"]`); submit('#modal form');
    await wait(() => expect(element('.form-error').textContent).toContain('assigned'));
    expect(server.service.snapshot().agents).toHaveLength(1);
  });
  it('applies explicit task provider/model/command choices ahead of an agent profile', async () => {
    const agent = server.service.catalog.createAgent({ name: 'Command default', provider: 'command', terminalMode: 'stream', model: 'profile-model', instructions: 'Profile instruction', context: 'Profile context', command: { executable: process.execPath, args: ['-e', 'console.log("profile command")'] } });
    await createProject(); click('#create-task'); input('#field-title', 'Explicit task override'); input('#field-agentId', agent.id);
    element('#field-agentId').dispatchEvent(new window.Event('change', { bubbles: true }) as unknown as Event);
    input('#field-provider', 'command'); element('#field-provider').dispatchEvent(new window.Event('change', { bubbles: true }) as unknown as Event);
    input('#field-model', 'task-model'); input('#field-executable', process.execPath); input('#field-args', JSON.stringify(['-e', 'console.log("task override")'])); submit('#modal form');
    await wait(() => expect(server.service.snapshot().tasks).toHaveLength(1));
    expect(server.service.snapshot().tasks[0]).toMatchObject({ providerOverride: 'command', modelOverride: 'task-model' });
    await wait(()=>expect(element('#modal').hasAttribute('open')).toBe(false));await wait(()=>element('[data-open-task]'));click('[data-open-task]');
    server.service.startTask(server.service.snapshot().tasks[0]!.id);
    await wait(() => expect(server.service.snapshot().runs[0]?.status).toBe('completed'));
    expect(server.service.snapshot().runs[0]?.executionSnapshot).toMatchObject({ provider: 'command', model: 'task-model', instructions: 'Profile instruction' });
    const output = server.service.snapshot().events.filter(value => value.type === 'stdout').map(value => value.message).join('');
    expect(output).toContain('task override'); expect(output).not.toContain('profile command');
  });
  it('starts ready tasks with an explicitly selected command profile and shows the real reason for queued work', async () => {
    const agent=server.service.catalog.createAgent({name:'Available worker',provider:'command',capabilities:['backend'],command:{executable:process.execPath,args:['-e','console.log("working");setInterval(()=>{},1000)']}});
    await createProject();click('#create-task');input('#field-title','Ready without extra checkboxes');input('#field-agentId',agent.id);element('#field-agentId').dispatchEvent(new window.Event('change',{bubbles:true}) as unknown as Event);input('#field-status','ready');input('#field-tags','backend');submit('#modal form');
    await wait(()=>expect(server.service.snapshot().runs).toHaveLength(1));
    const first=server.service.snapshot().tasks[0]!;expect(first.agentId).toBe(agent.id);expect(first.status).toBe('running');
    await wait(()=>expect(element('#modal').hasAttribute('open')).toBe(false));click(`[data-open-task="${first.id}"]`);
    expect(window.document.querySelector('input[name="autoStart"]')).toBeNull();
    await wait(()=>expect(element('.task-card').textContent).toContain('Çalışıyor'));
    const queued=server.service.createTask({projectId:first.projectId,title:'Wait for the workspace',agentId:agent.id,status:'ready',tags:['backend']});
    await wait(()=>expect(server.service.snapshot().tasks.find(task=>task.id===queued.id)?.queueReason).toBeTruthy());
    await wait(()=>expect(element(`[data-open-task="${queued.id}"]`).textContent).toContain(server.service.snapshot().tasks.find(task=>task.id===queued.id)!.queueReason!));
    expect(window.document.querySelector('[data-run-timer]')).not.toBeNull();
    await server.service.stop(first.currentRunId!);
    await wait(()=>expect(server.service.snapshot().runs).toHaveLength(2));
    await server.service.stop(server.service.snapshot().tasks.find(task=>task.id===queued.id)!.currentRunId!);
  },20000);
  it('fills the AI workspace with a read-only provider draft and creates only on explicit action, keeping edit drafts', async () => {
    const reply={reply:'İsteğini görev taslağına dönüştürdüm.',drafts:[{key:'feature',title:'Build the requested feature',description:'Implement the feature and verify its acceptance criteria.',status:'ready'}]};
    // A local Codex protocol fixture exercises the real provider invocation and read-only flags without a cloud account.
    const bin=join(directory,'fixture-bin');await mkdir(bin);const script=`if(!process.argv.includes('read-only'))throw new Error('read-only planning is required');let p='';process.stdin.on('data',v=>p+=v);process.stdin.on('end',()=>console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:${JSON.stringify(JSON.stringify(reply))}}})));`;
    if(process.platform==='win32'){const shim=join(bin,'codex-fixture.cjs');await writeFile(shim,script);await writeFile(join(bin,'codex.cmd'),`@echo off\r\n"${process.execPath}" "${shim}" %*\r\n`);}else await writeFile(join(bin,'codex'),`#!/usr/bin/env node\n${script}`,{mode:0o755});
    vi.stubEnv('PATH',`${bin}${delimiter}${process.env.PATH||''}`);
    const planner=server.service.catalog.createAgent({name:'Planning fixture',provider:'codex'});
    await createProject();expect(window.document.querySelector('#planner-form')).toBeNull();click('#ai-create-task');input('#ai-agent',planner.id);element('#ai-agent').dispatchEvent(new window.Event('change',{bubbles:true}) as unknown as Event);sendAI('Yeni özelliği planla ve görev taslağını doldur.');
    await wait(()=>expect(element('#ai-chat-log').textContent).toContain(reply.reply));
    expect(server.service.snapshot().tasks).toHaveLength(0);expect(server.service.snapshot().runs).toHaveLength(0);expect(server.service.snapshot().plannerMessages).toHaveLength(0);
    expect(element('[data-ai-draft="feature"] [data-ai-title]').textContent).toBe(reply.drafts[0]!.title);
    click('[data-ai-draft="feature"] [data-ai-create]');await wait(()=>expect(server.service.snapshot().tasks).toHaveLength(1));expect(server.service.snapshot().tasks[0]!.status).toBe('backlog');expect(server.service.snapshot().runs).toHaveLength(0);
    await wait(()=>expect(element<HTMLButtonElement>('[data-ai-draft="feature"] [data-ai-open-task]').disabled).toBe(false));click('[data-ai-draft="feature"] [data-ai-open-task]');click('#close-panel');
    const task=server.service.snapshot().tasks[0]!;await wait(()=>expect(window.document.querySelector(`[data-open-task="${task.id}"]`)).not.toBeNull());click(`[data-open-task="${task.id}"]`);click('#detail-tab-console');await consoleMounted();
    input('#task-message-input','Bir sonraki adım için notum.');submit('#task-message-form');
    await wait(()=>expect(server.service.snapshot().messages.some(message=>message.text==='Bir sonraki adım için notum.')).toBe(true));
    server.service.postMessage(task.id,{authorType:'agent',agentId:planner.id,text:'Notunu aldım; önce testleri inceleyeceğim.'});
    await wait(()=>expect(element('.conversation-history').textContent).toContain('Notunu aldım'));
    input('#task-message-input','SSE sırasında kaybolmayan taslak');element('#task-message-input').focus();
    server.service.updateTask(task.id,{priority:7});
    await wait(()=>expect(element('.task-card').textContent).toContain('Build the requested feature'));
    expect((element('#task-message-input') as HTMLTextAreaElement).value).toBe('SSE sırasında kaybolmayan taslak');
    click('[data-detail-tab="info"]');expect(element<HTMLInputElement>('#info-title').value).toBe(task.title);click('[data-info-edit-description]');expect(element<HTMLTextAreaElement>('#info-description').value).toBe(task.description);
    input('#info-description','Updated instructions from the edit form');submit('#info-description-form');
    await wait(()=>expect(server.service.snapshot().tasks[0]?.description).toBe('Updated instructions from the edit form'));
    await wait(()=>expect(window.document.querySelector('#info-description')).toBeNull());expect(element('.task-description').textContent).toContain('Updated instructions from the edit form');
    click('[data-detail-tab="console"]');click('[data-action="fullscreen-session"]');expect(element('.app-shell').classList.contains('session-fullscreen')).toBe(true);
    click('[data-action="fullscreen-session"]');expect((element('#task-message-input') as HTMLTextAreaElement).value).toBe('SSE sırasında kaybolmayan taslak');
  },20000);
  it('hides providers that are not added from the task, agent and workflow pickers and from token usage', async () => {
    await withLibrary();
    const codexAgent=server.service.catalog.createAgent({name:'Codex reviewer',provider:'codex'}),claudeAgent=server.service.catalog.createAgent({name:'Claude reviewer',provider:'claude'});
    // A custom provider that is not added is not offered either.
    server.service.updateSettings({customProviders:[{name:'Echo tool',executable:process.execPath}]});
    server.service.updateSettings({addedProviders:['codex','copilot']});
    const values=(selector:string)=>[...window.document.querySelectorAll<HTMLOptionElement>(`${selector} option`)].map(option=>option.value);
    const closeModal=async()=>{click('#close-modal');await wait(()=>expect(element('#modal').hasAttribute('open')).toBe(false));};
    await createProject();await wait(()=>expect(element('#token-countdown').textContent).not.toBe(''));
    click('#token-countdown');await wait(()=>expect(window.document.querySelector('[data-token-provider="codex"]')).not.toBeNull());
    await wait(()=>expect([...window.document.querySelectorAll<HTMLElement>('[data-token-provider]')].map(item=>item.dataset.tokenProvider)).toEqual(['codex','copilot']));
    await closeModal();
    // The project adds Claude Code for itself: its tasks may use it, but agent profiles are global and follow the work settings.
    server.service.updateProject(server.service.snapshot().projects[0]!.id,{providerSettings:{addedProviders:['codex','copilot','claude']}});
    await wait(()=>expect(window.document.querySelector('#create-task')).not.toBeNull());await new Promise(resolve=>setTimeout(resolve,200));
    click('#create-task');expect(values('#field-provider')).toEqual(['','codex','claude','copilot','command']);expect(values('#field-agentId')).toEqual(['',codexAgent.id,claudeAgent.id]);
    const menuProviders=[...window.document.querySelectorAll<HTMLElement>('#field-model-menu [data-provider-value]')].map(item=>item.dataset.providerValue);expect(menuProviders).toContain('claude');expect(menuProviders).not.toContain('agy');
    await closeModal();
    click('#agents-nav');click('#create-task');expect(values('#field-provider')).toEqual(['codex','copilot','command']);await closeModal();
    // Dictation offers only added providers that have it: Codex here, although Claude Code is the saved choice.
    click('#settings-button');click('#settings-tab-voice');expect(values('#field-voiceProvider')).toEqual(['codex']);click('#settings-back');
    // A profile kept from before still shows its own provider, marked as not added.
    await wait(()=>expect(window.document.querySelector(`[data-edit-agent="${claudeAgent.id}"]`)).not.toBeNull());click(`[data-edit-agent="${claudeAgent.id}"]`);
    expect(values('#field-provider')).toEqual(['codex','claude','copilot','command']);expect(element('#field-provider option[value="claude"]').textContent).toBe('Claude Code · eklenmedi');await closeModal();
    // A workflow for every project follows the work settings; one for the project follows the project's providers.
    click('#workflows-nav');click('#create-task');click('#add-workflow-step');expect(values('[data-step-agent]')).toEqual(['',codexAgent.id]);
    const owner=element<HTMLSelectElement>('#modal [name="projectId"]');owner.value=server.service.snapshot().projects[0]!.id;owner.dispatchEvent(new window.Event('change',{bubbles:true}) as unknown as Event);expect(values('[data-step-agent]')).toEqual(['',codexAgent.id,claudeAgent.id]);await closeModal();
  });
  it('creates an ordered named workflow in UI and runs the requested deployment agent after implementation', async () => {
    await withLibrary();
    const frontend=server.service.catalog.createAgent({name:'Frontend worker',provider:'command',capabilities:['frontend'],command:{executable:process.execPath,args:['-e','require("fs").appendFileSync("order.txt","frontend\\n")']}});
    const deploy=server.service.catalog.createAgent({name:'Deploy worker',provider:'command',capabilities:['deploy'],command:{executable:process.execPath,args:['-e','require("fs").appendFileSync("order.txt","deploy\\n")']}});
    await createProject();click('#workflows-nav');click('#create-task');input('#field-name','Frontend then deploy');
    click('#add-workflow-step');input('[data-step-name]','Implement');input('[data-step-agent]',frontend.id);
    click('#add-workflow-step');const rows=window.document.querySelectorAll('[data-workflow-step]');
    (rows[1]!.querySelector('[data-step-name]') as unknown as HTMLInputElement).value='Deploy';(rows[1]!.querySelector('[data-step-agent]') as unknown as HTMLSelectElement).value=deploy.id;(rows[1]!.querySelector('[data-step-condition]') as unknown as HTMLSelectElement).value='deploy_requested';submit('#modal form');
    await wait(()=>expect(server.service.snapshot().workflows).toHaveLength(1));
    const workflow=server.service.snapshot().workflows[0]!;expect(workflow.steps.map(step=>step.agentId)).toEqual([frontend.id,deploy.id]);
    // The form lists workflows from renderer state, which can trail the server snapshot.
    await wait(()=>expect(window.document.querySelector('#modal')?.hasAttribute('open')).toBe(false));
    click(`[data-project="${server.service.snapshot().projects[0]!.id}"]`);click('#create-task');
    await wait(()=>expect(window.document.querySelector(`#field-workflowId option[value="${workflow.id}"]`)).not.toBeNull());
    input('#field-title','Implement and deploy');input('#field-workflowId',workflow.id);input('#field-status','ready');
    (element('input[name="workflowRequested"]') as HTMLInputElement).checked=true;(element('input[name="deployRequested"]') as HTMLInputElement).checked=true;
    (element('input[name="autoMergeInherit"]') as HTMLInputElement).checked=false;(element('input[name="autoMerge"]') as HTMLInputElement).checked=true;submit('#modal form');
    await wait(()=>expect(server.service.snapshot().tasks[0]?.workflowProgress?.status).toBe('completed'));
    expect((await readFile(join(directory,'order.txt'),'utf8')).trim().split('\n')).toEqual(['frontend','deploy']);
    expect(server.service.snapshot().runs.map(run=>run.executionSnapshot?.agent?.id)).toEqual([frontend.id,deploy.id]);
    expect(server.service.snapshot().tasks[0]).toMatchObject({status:'done',workflowId:workflow.id,requestedActions:['deploy'],autoMerge:true});
    await wait(()=>expect(element('#modal').hasAttribute('open')).toBe(false));click('[data-open-task]');
    await wait(()=>expect(window.document.querySelector('[data-detail-tab="info"]')).not.toBeNull());click('[data-detail-tab="info"]');
    expect((element('#info-workflowId') as HTMLSelectElement).value).toBe(workflow.id);expect((element('#info-workflowRequested') as HTMLInputElement).checked).toBe(true);expect((element('#info-deployRequested') as HTMLInputElement).checked).toBe(true);expect((element('#info-autoMerge') as HTMLInputElement).checked).toBe(true);
    element<HTMLInputElement>('#info-autoMerge').checked=false;commit('#info-autoMerge');await wait(()=>expect(server.service.snapshot().tasks[0]?.autoMerge).toBe(false));expect(server.service.snapshot().tasks[0]?.requestedActions).toEqual(['deploy']);
  },20000);
  it('opens a running task session from the project terminal menu in a pane with its title and task status', async () => {
    await createProject();const project=server.service.snapshot().projects[0]!;
    const task=server.service.createTask({projectId:project.id,title:'Menu session task',provider:'command',terminalMode:'stream',command:{executable:process.execPath,args:['-e','setInterval(()=>{},1000)']}});
    const run=server.service.startTask(task.id);
    click('#project-tab-terminal');await wait(()=>expect(element<HTMLElement>('[data-terminal-empty]').hidden).toBe(false));
    click('[data-terminal-menu]');
    const item=`[data-terminal-menu-list] [data-terminal-open="session:${run.id}"]`;
    await wait(()=>expect(window.document.querySelector(item)).not.toBeNull());
    expect(element(item).textContent).toContain('Menu session task');expect(element(`${item} .status-pill`)).not.toBeNull();expect(element(item).getAttribute('aria-current')).toBe('false');
    click(item);
    const pane=`.project-terminal [data-terminal-pane="${run.id}"]`;
    await wait(()=>expect(window.document.querySelector(`${pane} [data-agent-console]`)).not.toBeNull());
    expect(element(`${pane} .terminal-pane-title`).textContent).toContain('Menu session task');expect(element(`${pane} .terminal-pane-head .status-pill`)).not.toBeNull();
    expect(JSON.parse(window.localStorage.getItem(`aiws.terminal-sessions.${project.id}`)!)).toEqual([run.id]);
    // The session is open in one place; each side offers to bring it over.
    click(`${pane} [data-open-task]`);
    await wait(()=>expect(window.document.querySelector('#task-panel .session-elsewhere [data-session-to-detail]')).not.toBeNull());
    click('#task-panel [data-session-to-detail]');
    await wait(()=>expect(window.document.querySelector(`${pane} [data-session-to-terminal]`)).not.toBeNull());
    expect(window.document.querySelector('#task-panel .session-elsewhere')).toBeNull();
    click(`${pane} [data-session-to-terminal]`);
    await wait(()=>expect(window.document.querySelector(`${pane} [data-agent-console]`)).not.toBeNull());
    expect(window.document.querySelector(`${pane} .session-elsewhere`)).toBeNull();
    // Closing the pane only hides the session.
    click(`${pane} [data-terminal-close]`);
    expect(window.document.querySelector(pane)).toBeNull();expect(element<HTMLElement>('[data-terminal-empty]').hidden).toBe(false);
    expect(server.service.snapshot().runs.find(value=>value.id===run.id)?.status).toBe('running');
    await server.service.stop(run.id);
  },20000);
  it('reads only the latest eight distinct finished sessions for the overview', async () => {
    await createProject();
    const projectId=server.service.snapshot().projects[0]!.id;
    for(let i=0;i<10;i++){
      const task=server.service.createTask({projectId,title:'Recent '+i,status:'done'});
      for(let j=0;j<3;j++){
        const at=new Date(Date.now()-(i*10+j+1)*1000).toISOString();
        server.service.store.records.addRun({id:`recent_${i}_${j}`,taskId:task.id,provider:'codex',status:'completed',startedAt:at,
          finishedAt:at,exitCode:0,executionMode:'native',pendingCommands:[],continuation:0} as never);
      }
    }
    broadcastEdits();
    await remountRenderer({'aiws.project':projectId});
    const reads=vi.spyOn(server.service,'runPage');
    click('#overview-nav');click('#overview-tab-sessions');
    await wait(()=>expect(window.eval('recentRunsKey')).toBeTruthy());
    await wait(()=>expect(window.document.querySelectorAll('.session-recent-row')).toHaveLength(8));
    const recent=reads.mock.calls.filter(([query])=>query.finishedSince);
    expect(recent).toHaveLength(1);
    expect(recent[0]![0].recentTasks).toBe(8);
    expect(window.eval('recentSessionRuns().map(run=>run.id)')).toEqual(Array.from({length:8},(_,i)=>`recent_${i}_0`));
  });

  it('lists an AIWS-started run in the live sessions overview and opens it in a pane when its card is clicked', async () => {
    await createProject();click('#overview-nav');click('#overview-tab-sessions');
    expect(element<HTMLElement>('[data-session-overview]').hidden).toBe(false);expect(element('#overview-tab-sessions').getAttribute('aria-selected')).toBe('true');
    expect(element('.session-empty').textContent).toContain('Çalışan oturum yok');
    const project=server.service.snapshot().projects[0]!;
    const task=server.service.createTask({projectId:project.id,title:'AIWS live arrival',provider:'command',terminalMode:'stream',command:{executable:process.execPath,args:['-e','console.log("LIVE_ARRIVAL");setInterval(()=>{},1000)']}});
    const run=server.service.startTask(task.id);
    expect(run.sessionId).toBeUndefined();
    // A new run is listed as a card; it opens only when the user picks it.
    await wait(()=>expect(window.document.querySelector(`[data-session-card="${run.id}"]`)).not.toBeNull());
    expect(element(`[data-session-card="${run.id}"]`).textContent).toContain('AIWS live arrival');
    expect(element('[data-session-filter="running"] strong').textContent).toBe('1');
    expect(element('#sessions-count').textContent).toBe('1');
    expect(window.document.querySelectorAll('.session-terminal [data-terminal-pane]')).toHaveLength(0);
    click(`[data-session-card="${run.id}"]`);
    expect(element('#overview-tab-terminal').getAttribute('aria-selected')).toBe('true');
    expect(window.document.querySelector(`.session-terminal [data-terminal-pane="${run.id}"]`)).not.toBeNull();
    // A stream run has no terminal output, so its pane shows the run's agent console.
    await wait(()=>expect(window.document.querySelector(`[data-terminal-pane="${run.id}"] [data-agent-console]`)).not.toBeNull());
    expect(element<HTMLElement>('.session-terminal [data-terminal-empty]').hidden).toBe(true);

    expect(element(`[data-terminal-pane="${run.id}"] .terminal-pane-title`).textContent).toContain('AIWS live arrival');

    await server.service.stop(run.id);
    // The ended session leaves the list; its pane stays until the user closes it.

    await wait(()=>expect(element<HTMLElement>(`[data-terminal-pane="${run.id}"] .terminal-exit-bar`).hidden).toBe(false));
    click(`[data-terminal-pane="${run.id}"] .terminal-exit-bar [data-terminal-close]`);
    expect(window.document.querySelectorAll('.session-terminal [data-terminal-pane]')).toHaveLength(0);

    // Back on the overview the run is listed among the ones that ended today and opens its task.
    await wait(()=>expect(element<HTMLElement>('.session-terminal [data-terminal-empty]').hidden).toBe(false));click('.session-terminal [data-terminal-empty] [data-overview-tab="sessions"]');
    expect(element<HTMLElement>('[data-session-overview]').hidden).toBe(false);
    await wait(()=>expect(window.document.querySelector(`.session-recent-row[data-open-task="${task.id}"]`)).not.toBeNull());
    click(`.session-recent-row[data-open-task="${task.id}"]`);
    await wait(()=>expect(element('#task-detail-title').textContent).toBe('AIWS live arrival'));
  });
  it('shows twelve sessions as filterable cards, opens chosen ones as panes, and keeps terminals across SSE updates', async () => {
    server.service.updateSettings({maxConcurrent:16});
    for(let index=0;index<12;index++){const workspace=join(directory,`workspace-${index}`);await mkdir(workspace);const project=server.service.createProject({name:`Project ${index}`,repositoryPath:workspace});const task=server.service.createTask({projectId:project.id,title:`Task ${index}`,provider:'command',terminalMode:'stream',command:{executable:process.execPath,args:['-e','console.log("session ready");setInterval(()=>{},1000)']}});server.service.startTask(task.id);}
    await wait(()=>expect(window.document.querySelectorAll('[data-project]')).toHaveLength(12));click('#overview-nav');click('#overview-tab-board');expect(window.document.querySelectorAll('.project-board-group')).toHaveLength(12);expect(window.document.querySelectorAll('.project-status-grid')).toHaveLength(12);
    // The overview shows every session as a card and opens nothing by itself.
    click('#overview-tab-sessions');await wait(()=>expect(window.document.querySelectorAll('[data-session-card]')).toHaveLength(12));
    const panes=()=>[...window.document.querySelectorAll('.session-terminal [data-terminal-pane]')].map(pane=>(pane as HTMLElement).dataset.terminalPane);
    expect(panes()).toHaveLength(0);expect(element('[data-session-filter="all"] strong').textContent).toBe('12');expect(element('[data-session-total]').textContent).toBe('12 aktif oturum');
    typeDraft('[data-session-search]','task 1');expect(window.document.querySelectorAll('[data-session-card]')).toHaveLength(3);
    click('[data-session-filter="needs"]');expect(element('[data-session-filter="needs"]').getAttribute('aria-pressed')).toBe('true');expect(window.document.querySelectorAll('[data-session-card]')).toHaveLength(0);expect(element('.session-filter-empty').textContent).toContain('Aramaya uyan oturum yok');
    click('[data-session-filter="needs"]');expect(element('[data-session-filter="all"]').getAttribute('aria-pressed')).toBe('true');typeDraft('[data-session-search]','');expect(window.document.querySelectorAll('[data-session-card]')).toHaveLength(12);
    const ids=server.service.snapshot().runs.map(run=>run.id);
    click(`[data-session-card="${ids[0]}"]`);expect(panes()).toEqual([ids[0]]);
    click('#overview-tab-sessions');click(`[data-session-card="${ids[1]}"]`);click('#overview-tab-sessions');click(`[data-session-card="${ids[2]}"]`);
    expect(panes()).toHaveLength(3);expect(element('.session-terminal .terminal-grid > .split')).not.toBeNull();
    await wait(()=>expect(window.document.querySelector(`[data-terminal-pane="${ids[0]}"] [data-agent-console]`)).not.toBeNull());const first=element(`[data-terminal-pane="${ids[0]}"] [data-agent-console]`);
    // Closing a pane only hides the session; it stays running and listed.
    click(`[data-terminal-pane="${ids[2]}"] [data-terminal-close]`);
    expect(panes()).not.toContain(ids[2]);expect(panes()).toHaveLength(2);

    expect(server.service.snapshot().runs.find(run=>run.id===ids[2])?.status).toBe('running');
    server.service.postMessage(server.service.snapshot().tasks[0]!.id,{text:'A state update'});
    await wait(()=>expect(server.service.snapshot().messages).toHaveLength(1));
    expect(panes()).not.toContain(ids[2]);expect(element(`[data-terminal-pane="${ids[0]}"] [data-agent-console]`)).toBe(first);
    // The overview keeps the panes' terminals and marks the open sessions.
    click('#overview-tab-sessions');expect(element(`[data-session-card="${ids[0]}"]`).classList.contains('is-open')).toBe(true);expect(element(`[data-session-card="${ids[2]}"]`).classList.contains('is-open')).toBe(false);
    click('#overview-tab-terminal');expect(element(`[data-terminal-pane="${ids[0]}"] [data-agent-console]`)).toBe(first);
    click('[data-terminal-menu]');expect(window.document.querySelector('[data-terminal-project]')).toBeNull();expect(window.document.querySelectorAll('[data-terminal-open^="session:"]')).toHaveLength(12);expect(element('[data-terminal-open="shell"]')).not.toBeNull();click('[data-terminal-menu]');
    const newWorkspace=join(directory,'new-arrival');await mkdir(newWorkspace);
    const project=server.service.createProject({name:'New arrival',repositoryPath:newWorkspace});
    const added=server.service.createTask({projectId:project.id,title:'New live arrival',provider:'command',command:{executable:process.execPath,args:['-e','setInterval(()=>{},1000)']}});
    const newRun=server.service.startTask(added.id);
    // A new session is listed but opens only when the user picks it.
    click('#overview-tab-sessions');await wait(()=>expect(window.document.querySelector(`[data-session-card="${newRun.id}"]`)).not.toBeNull());click('#overview-tab-terminal');
    expect(panes()).not.toContain(newRun.id);
    click('#overview-tab-sessions');click(`[data-session-card="${newRun.id}"]`);
    expect(panes()).toContain(newRun.id);expect(panes()).toHaveLength(3);

    expect(JSON.parse(window.localStorage.getItem('aiws.session-terminals')!)).toContain(newRun.id);
    expect(window.localStorage.getItem('aiws.session-terminal-layout')).toContain(newRun.id);
    expect(element(`[data-terminal-pane="${ids[0]}"] [data-agent-console]`)).toBe(first);
    click('[data-shortcuts-toggle]');expect(element<HTMLElement>('.session-terminal [data-shortcuts-pop]').hidden).toBe(false);
    await server.service.stop(newRun.id);

    await wait(()=>expect(element<HTMLElement>(`[data-terminal-pane="${newRun.id}"] .terminal-exit-bar`).hidden).toBe(false));
    click('.session-terminal [data-shell-close]');await wait(()=>expect(panes()).toHaveLength(0));

    click('#sidebar-toggle');expect(element('.app-shell').classList.contains('sidebar-collapsed')).toBe(true);
    for(const run of server.service.snapshot().runs.filter(run=>['running','waiting','paused'].includes(run.status)))await server.service.stop(run.id);
  },60000);
  it('detects GitHub repository projects without connecting until one is chosen', async () => {
    server.service.updateSettings({autoSyncSeconds:0});
    vi.spyOn(server.service,'detectRepository').mockResolvedValue({repository:'owner/repo',owner:'owner',ownerType:'user',defaultBranch:'main',projects:[{id:'PVT_test',number:12,title:'Engineering board',url:'https://github.com/users/owner/projects/12',owner:'owner',ownerType:'user',linked:true},{id:'PVT_other',number:12,title:'Other owner board',url:'https://github.com/orgs/other/projects/12',owner:'other',ownerType:'organization',linked:false}],suggestedProject:12});
    const connect=vi.spyOn(server.service,'connectProject').mockImplementation(async(id,options)=>{const value=options as {projectOwner:string;projectOwnerType:'user'|'organization'};return server.service.updateProject(id,{connection:{host:'github',repository:'owner/repo',owner:value.projectOwner,ownerType:value.projectOwnerType,number:12}});});
    click('#create-project');input('#field-name','Detected project');input('#field-repositoryPath',directory);click('#detect-repository');
    await wait(()=>expect(element('#connection-project').textContent).toContain('Engineering board'));
    expect((element('#connection-project') as HTMLSelectElement).value).toBe('');expect((element('#github-enabled') as HTMLInputElement).checked).toBe(false);input('#connection-project','PVT_other');submit('#modal form');
    await wait(()=>expect(connect).toHaveBeenCalledWith(expect.any(String),{importLabels:true,exportLabels:false,projectNumber:12,projectOwner:'other',projectOwnerType:'organization'}));
    expect(server.service.snapshot().projects[0]?.connection).toMatchObject({repository:'owner/repo',number:12,owner:'other',ownerType:'organization'});
  });
  it('defaults managed native sessions to public conversation records and opens their actual CLI only from the terminal tab', async () => {
    const family=seedCodexAgentFamily(join(directory,'codex-history'),directory);
    const bin=join(directory,'native-default-bin');await mkdir(bin);
    const script=join(bin,'native.cjs');await writeFile(script,'console.log("RAW_NATIVE_DEFAULT");setInterval(()=>{},1000);');
    if(process.platform==='win32')await writeFile(join(bin,'codex.cmd'),'@echo off\r\n"'+process.execPath+'" "'+script+'"\r\n');
    else await writeFile(join(bin,'codex'),'#!/usr/bin/env node\nimport('+JSON.stringify(script)+');\n',{mode:0o755});
    const pathKey=Object.keys(process.env).find(key=>key.toLowerCase()==='path')||'PATH';vi.stubEnv(pathKey,bin+delimiter+(process.env[pathKey]||''));
    await createProject();const project=server.service.snapshot().projects[0]!;
    const task=server.service.createTask({projectId:project.id,title:'Native conversation default',provider:'codex',terminalMode:'pty'});
    const run=server.service.startTask(task.id);server.service.run(run.id).sessionId=family.rootId;
    server.service.postMessage(task.id,{text:'Visible native progress',authorType:'agent'});
    await wait(()=>expect(window.document.querySelector(`[data-open-task="${task.id}"]`)).not.toBeNull());click(`[data-open-task="${task.id}"]`);
    await wait(()=>expect(element('#task-panel .cv-timeline').textContent).toContain('ROOT_PUBLIC_ONLY'));
    expect(element('#task-panel .cv-timeline').textContent).not.toContain('CHILD_PUBLIC_1');
    expect(element<HTMLElement>('.cv-scroll').hidden).toBe(false);expect(element<HTMLElement>('.cv-native-terminal').hidden).toBe(true);
    expect(element<HTMLElement>('.cv-composer').hidden).toBe(false);
    const root=element('[data-agent-console]');input('#task-message-input','Preserve native draft');
    click('[data-detail-tab="terminal"]');expect(element<HTMLElement>('.cv-scroll').hidden).toBe(true);
    await wait(()=>expect(element('.cv-terminal-host').textContent).toContain('RAW_NATIVE_DEFAULT'));
    click('[data-detail-tab="console"]');expect(element('[data-agent-console]')).toBe(root);expect(element<HTMLTextAreaElement>('#task-message-input').value).toBe('Preserve native draft');
    click('[data-detail-tab="terminal"]');click('#close-panel');click(`[data-open-task="${task.id}"]`);
    expect(element('[data-detail-tab="console"]').getAttribute('aria-selected')).toBe('true');
    await server.service.stop(run.id);
  },15000);
  it('keeps a compact per-script argument history and restores the latest value, including an empty run', async () => {
    await createProject();const project=server.service.snapshot().projects[0]!;
    server.service.updateProject(project.id,{runScripts:[{name:'Deploy',command:'deploy',askArgs:true}]});
    await wait(()=>expect(element<HTMLElement>('#run-control').hidden).toBe(false));
    const script=server.service.snapshot().projects[0]!.runScripts![0]!;
    server.service.runScriptMemory.save(project.id,script.id,['--latest','--previous','--third','--fourth','--fifth']);
    click('#run-script-button');await wait(()=>expect(element<HTMLTextAreaElement>('#run-args-input').value).toBe('--latest'));expect(element<HTMLElement>('#run-args-popover').hidden).toBe(false);
    const args=element<HTMLTextAreaElement>('#run-args-input');args.value='';args.dispatchEvent(new window.KeyboardEvent('keydown',{key:'ArrowUp',bubbles:true,cancelable:true}));
    expect(element<HTMLElement>('#run-args-history').hidden).toBe(false);expect(window.document.querySelectorAll('#run-args-history [data-run-args-history]')).toHaveLength(5);
    click('#run-args-history [data-run-args-history="1"]');expect(args.value).toBe('--previous');
    args.value='--new';submit('#run-args-form');
    await wait(()=>expect(server.service.runScriptMemory.history(project.id,script.id)).toEqual(['--new','--latest','--previous','--third','--fourth']));
    args.value='';submit('#run-args-form');
    await wait(()=>expect(server.service.runScriptMemory.history(project.id,script.id)[0]).toBe(''));
    click('#run-script-button');await wait(()=>expect(element<HTMLElement>('#run-args-popover').hidden).toBe(false));expect(element<HTMLTextAreaElement>('#run-args-input').value).toBe('');
  });
  it('removes script argument history without selecting or running it and keeps repeated runs distinct', async () => {
    await createProject();const project=server.service.snapshot().projects[0]!;
    server.service.updateProject(project.id,{runScripts:[{name:'Deploy',command:'deploy',askArgs:true}]});
    await wait(()=>expect(element<HTMLElement>('#run-control').hidden).toBe(false));
    const script=server.service.snapshot().projects[0]!.runScripts![0]!;
    server.service.runScriptMemory.save(project.id,script.id,['--latest','--previous']);
    click('#run-script-button');await wait(()=>expect(element<HTMLTextAreaElement>('#run-args-input').value).toBe('--latest'));
    input('#run-args-input','unsent draft');
    click('[data-remove-run-args-history="0"]');
    await wait(()=>expect(window.document.querySelectorAll('[data-run-args-history]')).toHaveLength(1));
    expect(server.service.runScriptMemory.history(project.id,script.id)).toEqual(['--previous']);
    expect(element<HTMLTextAreaElement>('#run-args-input').value).toBe('unsent draft');
    expect(element<HTMLElement>('#run-args-popover').hidden).toBe(false);
    expect(server.service.projectTerminals.list(project.id)).toHaveLength(0);
    element('#run-args-input').dispatchEvent(new window.KeyboardEvent('keydown',{key:'Escape',bubbles:true}));
    click('#run-script-button');await wait(()=>expect(element<HTMLTextAreaElement>('#run-args-input').value).toBe('--previous'));
    submit('#run-args-form');
    await wait(()=>expect(element<HTMLElement>('#run-args-popover').hidden).toBe(true));
    click('#run-script-button');await wait(()=>expect(element<HTMLElement>('#run-args-popover').hidden).toBe(false));
    expect(window.document.querySelectorAll('[data-run-args-history]')).toHaveLength(1);
    click('[data-remove-run-args-history="0"]');
    await wait(()=>expect(element<HTMLElement>('#run-args-history').hidden).toBe(true));
    expect(server.service.runScriptMemory.history(project.id,script.id)).toEqual([]);
    expect(element<HTMLElement>('#run-args-history-hint').hidden).toBe(true);
    expect(window.document.activeElement).toBe(element('#run-args-input'));
  });
  it('scans PowerShell parameters and stores run history as named values', async () => {
    await createProject();const project=server.service.snapshot().projects[0]!,file=join(directory,'deploy.ps1');
    await writeFile(file,`param(
      # Ad çözülmezse güncel sunucu IP'sini -Ip ile verin.
      [Alias('Ip')]
      [string]$ServerHost = 'build-host',
      [string]$ServerUser = 'deploy',
      [string]$KeyPath = 'D:\\keys\\deploy-ed25519',
      [string]$RemoteDir = '/home/deploy/services/demo-app',
      [string[]]$Only = @(),
      [switch]$PreflightOnly,
      [switch]$ResetTestDatabase
    )
    Write-Output $ServerHost`);
    server.service.updateProject(project.id,{runScripts:[{name:'Deploy',path:'deploy.ps1',askArgs:true}]});
    await wait(()=>expect(element<HTMLElement>('#run-control').hidden).toBe(false));const script=server.service.snapshot().projects[0]!.runScripts![0]!;
    click('#run-script-button');await wait(()=>expect(element<HTMLElement>('#run-args-popover').hidden).toBe(false));await wait(()=>expect(element<HTMLElement>('#run-args-fields').hidden).toBe(false));
    expect(window.document.querySelectorAll('#run-args-fields [data-run-args-name]')).toHaveLength(7);
    const value=element<HTMLInputElement>('#run-args-fields [data-run-args-name="Ip"]');
    expect(value.value).toBe('build-host');
    expect(element<HTMLInputElement>('#run-args-fields [data-run-args-name="ServerUser"]').value).toBe('deploy');
    expect(element<HTMLInputElement>('#run-args-fields [data-run-args-name="KeyPath"]').value).toBe('D:\\keys\\deploy-ed25519');
    expect(element<HTMLInputElement>('#run-args-fields [data-run-args-name="RemoteDir"]').value).toBe('/home/deploy/services/demo-app');
    expect(element<HTMLInputElement>('#run-args-fields [data-run-args-name="Only"]').placeholder).toBe('@()');
    expect(element<HTMLInputElement>('#run-args-fields [data-run-args-name="PreflightOnly"]').checked).toBe(false);
    expect(element<HTMLInputElement>('#run-args-fields [data-run-args-name="ResetTestDatabase"]').checked).toBe(false);
    value.value='10.0.0.5';submit('#run-args-form');
    const expected={Ip:'10.0.0.5',ServerUser:'deploy',KeyPath:'D:\\keys\\deploy-ed25519',RemoteDir:'/home/deploy/services/demo-app',Only:'',PreflightOnly:false,ResetTestDatabase:false};
    await wait(()=>expect(server.service.runScriptMemory.history(project.id,script.id)[0]).toEqual(expected));
    await wait(()=>expect(server.service.projectTerminals.list(project.id).some(run=>run.scriptArgs==='-Ip 10.0.0.5 -ServerUser deploy -KeyPath D:\\keys\\deploy-ed25519 -RemoteDir /home/deploy/services/demo-app')).toBe(true));
    click('#run-script-button');await wait(()=>expect(element<HTMLElement>('#run-args-popover').hidden).toBe(false));await wait(()=>expect(element<HTMLElement>('#run-args-fields').hidden).toBe(false));
    expect(value.value).toBe('10.0.0.5');
    submit('#run-args-form');
    await wait(()=>expect(element<HTMLElement>('#run-args-popover').hidden).toBe(true));
    click('#run-script-button');await wait(()=>expect(element<HTMLElement>('#run-args-popover').hidden).toBe(false));await wait(()=>expect(element<HTMLElement>('#run-args-fields').hidden).toBe(false));
    expect(window.document.querySelectorAll('[data-run-args-history]')).toHaveLength(1);
    expect(server.service.runScriptMemory.history(project.id,script.id)).toEqual([expected]);
    click('[data-remove-run-args-history="0"]');
    await wait(()=>expect(element<HTMLElement>('#run-args-history').hidden).toBe(true));
    expect(server.service.runScriptMemory.history(project.id,script.id)).toEqual([]);
    expect(element<HTMLInputElement>('#run-args-fields [data-run-args-name="Ip"]').value).toBe('10.0.0.5');
  },20000);
  it('runs the selected project script from the header Run button in a terminal tab', async () => {
    class Probe { options={disableStdin:false}; target:HTMLElement|null=null; loadAddon(){} open(target:HTMLElement){this.target=target;} write(value:string){if(this.target)this.target.textContent=(this.target.textContent||'')+value;} reset(){} onData(){} onResize(){} dispose(){} focus(){} }
    (window as unknown as {Terminal:unknown}).Terminal=Probe;
    const file=process.platform==='win32'?'build.ps1':'build.sh';await writeFile(join(directory,file),process.platform==='win32'?'Write-Output "RUN_SCRIPT_OK"':'echo RUN_SCRIPT_OK');
    await createProject();const project=server.service.snapshot().projects[0]!;
    expect(element<HTMLElement>('#run-control').hidden).toBe(true);
    server.service.updateProject(project.id,{runScripts:[{name:'Build',path:file}]});
    await wait(()=>expect(element<HTMLElement>('#run-control').hidden).toBe(false));
    // A single script is one button that names and runs it; a picker appears once there are more.
    expect(element<HTMLSelectElement>('#run-script-select').hidden).toBe(true);expect(element('#run-script-button').textContent).toBe("Run 'Build'");expect(element('#run-control').classList.contains('single')).toBe(true);
    server.service.updateProject(project.id,{runScripts:[{name:'Build',path:file},{name:'Lint',command:'echo lint'}]});
    await wait(()=>expect(element<HTMLSelectElement>('#run-script-select').hidden).toBe(false));
    expect(element('#run-script-select').textContent).toContain('Build');expect(element('#run-script-button').textContent).toBe('Run');expect(element('#run-control').classList.contains('single')).toBe(false);
    server.service.updateProject(project.id,{runScripts:[{name:'Build',path:file}]});
    await wait(()=>expect(element<HTMLSelectElement>('#run-script-select').hidden).toBe(true));
    click('#run-script-button');
    await wait(()=>expect(server.service.projectTerminals.list(project.id)).toHaveLength(1));
    expect(server.service.projectTerminals.list(project.id)[0]).toMatchObject({terminalKind:'script',title:'Build'});
    expect(element('#project-tab-terminal').getAttribute('aria-selected')).toBe('true');
    await wait(()=>expect(server.service.projectTerminals.get(project.id,server.service.projectTerminals.list(project.id)[0]!.id).run.terminalOutput).toContain('RUN_SCRIPT_OK'));
    const terminal=server.service.projectTerminals.list(project.id)[0]!,terminalView=element(`[data-terminal-pane="${terminal.id}"] .terminal-instance`);
    expect(element(`[data-terminal-pane="${terminal.id}"] .terminal-pane-head`).lastElementChild).toBe(element(`[data-terminal-pane="${terminal.id}"] [data-terminal-close]`));
    click(`[data-terminal-pane="${terminal.id}"] [data-terminal-restart]`);
    await wait(()=>expect(server.service.projectTerminals.get(project.id,terminal.id).run.terminalOutput!.split('RUN_SCRIPT_OK').length).toBe(3));
    expect(element(`[data-terminal-pane="${terminal.id}"] .terminal-instance`)).toBe(terminalView);
    await wait(()=>expect(terminalView.textContent!.split('RUN_SCRIPT_OK').length).toBeGreaterThan(2));
  },20000);
  it('sets the global worker defaults and a project\'s own worker image and limits', async () => {
    await createProject();const project=server.service.snapshot().projects[0]!;
    click('#settings-button');click('#settings-tab-execution');click('#settings-subtab-work-execution-worker');
    expect(element<HTMLInputElement>('#field-worker-cpuLimit').value).toBe('2');expect(element<HTMLInputElement>('#field-worker-timeoutMinutes').value).toBe('1440');
    // The fields come from the settings the service sends: the counts take numbers, CPU and memory take quantities.
    expect(([...window.document.querySelectorAll('[name^="worker-"]')] as HTMLInputElement[]).map(field=>`${field.name}:${field.type}`)).toEqual(['worker-cpuRequest:text','worker-cpuLimit:text','worker-memoryRequest:text','worker-memoryLimit:text','worker-pidsLimit:number','worker-timeoutMinutes:number']);
    edit('#field-worker-cpuLimit','4');edit('#field-worker-memoryLimit','8Gi');edit('#field-workerImages','ghcr.io/acme/python-worker:3.13\n registry.example.com/team-a/* \n');
    submit('#settings-form');
    await wait(()=>expect(server.service.snapshot().settings).toMatchObject({worker:{cpuRequest:'250m',cpuLimit:'4',memoryRequest:'512Mi',memoryLimit:'8Gi',pidsLimit:512,timeoutMinutes:1440},workerImages:['ghcr.io/acme/python-worker:3.13','registry.example.com/team-a/*']}));
    await wait(()=>expect(element('#settings-save-status').textContent).toBe('Kaydedildi'));
    // A value the service refuses is shown and nothing is saved.
    edit('#field-worker-cpuLimit','-1');submit('#settings-form');
    await wait(()=>expect(element('#settings-save-status').textContent).toContain('worker.cpuLimit must be'));expect(server.service.snapshot().settings.worker.cpuLimit).toBe('4');
    edit('#field-worker-cpuLimit','4');edit('#field-worker-pidsLimit','10');submit('#settings-form');
    await wait(()=>expect(element('#settings-save-status').textContent).toContain('worker.pidsLimit must be a whole number of processes from 64 to 65536'));expect(server.service.snapshot().settings.worker.pidsLimit).toBe(512);
    click('#settings-discard');
    click('#settings-back');click('#project-tab-settings');click('#settings-tab-execution');click('#settings-subtab-project-execution-worker');
    // Empty project fields show the global values they inherit.
    expect(element<HTMLInputElement>('#settings-field-worker-cpuLimit').placeholder).toBe('4');expect(element<HTMLInputElement>('#settings-field-worker-image').placeholder).toBe('aiws-control-worker:local');
    input('#settings-field-worker-image','ghcr.io/acme/python-worker:3.13');input('#settings-field-worker-memoryLimit','16Gi');input('#settings-field-worker-pidsLimit','2048');
    submit('#project-settings-form');
    await wait(()=>expect(server.service.snapshot().projects[0]?.worker).toEqual({image:'ghcr.io/acme/python-worker:3.13',memoryLimit:'16Gi',pidsLimit:2048}));
    await wait(()=>expect(element('#project-settings-save-state').textContent).toBe('Tüm değişiklikler kaydedildi'));
    input('#settings-field-worker-image','');submit('#project-settings-form');
    await wait(()=>expect(server.service.project(project.id).worker).toEqual({memoryLimit:'16Gi',pidsLimit:2048}));
  });
  it('adds, edits and removes run scripts, including custom commands, from a modal in project settings', async () => {
    await createProject();const project=server.service.snapshot().projects[0]!;
    click('#project-tab-settings');click('#settings-tab-execution');click('#settings-subtab-project-execution-scripts');expect(element('.run-scripts-empty').textContent).toContain('Henüz run scripti yok');
    click('#settings-add-run-script');expect(element('#modal').hasAttribute('open')).toBe(true);expect(element('#modal-title').textContent).toBe('Run scripti ekle');
    expect(element('#run-script-args').tagName).toBe('TEXTAREA');expect(element('[data-kind-panel="command"]').hidden).toBe(true);
    const custom=element<HTMLInputElement>('input[name="kind"][value="command"]');custom.checked=true;custom.dispatchEvent(new window.Event('change',{bubbles:true}));
    expect(element('[data-kind-panel="command"]').hidden).toBe(false);expect(element('[data-kind-panel="file"]').hidden).toBe(true);
    input('#run-script-name','Do something');input('#run-script-command','myapp dosomething');input('#run-script-args','--port 3000\n--verbose');element('#run-script-args').dispatchEvent(new window.Event('input',{bubbles:true}));
    expect(element('#run-script-preview').textContent).toBe('myapp dosomething --port 3000 --verbose');
    submit('#modal form');
    await wait(()=>expect(server.service.snapshot().projects[0]?.runScripts).toEqual([{id:expect.any(String),name:'Do something',command:'myapp dosomething',args:'--port 3000\n--verbose'}]));
    await wait(()=>expect(element('.run-script-card').textContent).toContain('myapp dosomething --port 3000 --verbose'));
    expect(element('#modal').hasAttribute('open')).toBe(false);
    click('[data-edit-run-script]');expect(element('#modal-title').textContent).toBe('Run scriptini düzenle');expect(element<HTMLInputElement>('#run-script-command').value).toBe('myapp dosomething');
    input('#run-script-name','Renamed');submit('#modal form');
    await wait(()=>expect(server.service.snapshot().projects[0]?.runScripts?.[0]?.name).toBe('Renamed'));
    expect(server.service.snapshot().projects[0]?.runScripts).toHaveLength(1);
    await wait(()=>expect(element('#run-script-button').textContent).toBe("Run 'Renamed'"));
    await wait(()=>expect(element('.run-script-card').textContent).toContain('Renamed'));click('[data-remove-run-script]');
    await wait(()=>expect(server.service.snapshot().projects.find(item=>item.id===project.id)?.runScripts).toEqual([]));
  },15000);
  it('reads only requested project terminals, coalesces shell events and keeps sidebar dots without offscreen panes', async () => {
    await createProject();
    expect(server.service.publicState(false).projectTerminalStatus).toEqual({});
    window.eval(`(()=>{
      const real=api;window.__requests=0;
      window.api=async(path,...args)=>{
        if(!/^\\/projects\\/[^/]+\\/terminals$/.test(path))return real(path,...args);
        window.__requests++;
        if(window.__requests===1)await new Promise(resolve=>{window.__release=resolve;});
        return [];
      };
      const original=state.projects;
      state.projects=[...original,...Array.from({length:500},(_,i)=>({...original[0],id:'extra'+i}))];
      state.projectTerminalStatus={extra15:true,extra25:false};
      prefetchVisibleShells(project());
      handleStreamEvent({type:'shells',projectId:'extra16',running:true});
      window.__checks=[projectTerminalsRunning('extra15'),projectTerminalsRunning('extra25'),projectTerminalsRunning('extra16'),projectShells.size];
      handleStreamEvent({type:'shells',projectId:'extra16',running:null});
      window.__checks.push(projectHasShells('extra16'));
      state.projects=original;state.projectTerminalStatus={};
    })()`);
    expect(window.eval('window.__checks')).toEqual([true,false,true,0,false]);
    expect(window.eval('window.__requests')).toBe(0);
    window.eval("for(let i=0;i<10;i++)handleStreamEvent({type:'shells',projectId})");
    expect(window.eval('window.__requests')).toBe(1);
    window.eval('window.__release()');
    await wait(()=>expect(window.eval('window.__requests')).toBe(2));
    await wait(()=>expect(window.eval('projectShells.get(projectId).loading')).toBe(false));
    expect(window.eval('window.__requests')).toBe(2);
    window.eval(`(()=>{
      const access=state.access;
      state.access={roles:{[projectId]:'viewer'},actions:{terminal:'member'}};
      dropRemovedTaskConsoles();
      handleStreamEvent({type:'shells',projectId});
      state.access=access;
    })()`);
    expect(window.eval('projectShells.size')).toBe(0);
    expect(window.eval('window.__requests')).toBe(2);
  });
  it('opens a project shell, sends input, preserves it across tabs, and isolates and closes terminals', async () => {
    await loadFloatingConsoleStyles();
    let onInput!: (value:string)=>void, onResize!: (size:{cols:number;rows:number})=>void;
    let opens=0;
    class ShellProbe {
      target:HTMLElement|null=null;
      options={disableStdin:false};
      open(target:HTMLElement){this.target=target;opens++;}
      write(value:string){if(this.target)this.target.textContent=(this.target.textContent||'')+value;}
      reset(){if(this.target)this.target.textContent='';}
      onData(callback:typeof onInput){onInput=callback;}
      onResize(callback:typeof onResize){onResize=callback;}
      dispose(){} focus(){}
    }
    const useShellProbe=()=>{(window as unknown as {Terminal:unknown}).Terminal=ShellProbe;};
    useShellProbe();
    await createProject();click('#project-tab-terminal');
    expect(element('#project-tab-terminal').getAttribute('aria-selected')).toBe('true');
    expect(element<HTMLElement>('#board-toolbar').hidden).toBe(true);
    expect(server.service.snapshot().runs).toHaveLength(0);
    click('[data-terminal-menu]');click('[data-terminal-open="shell"]');
    const project=server.service.snapshot().projects[0]!;
    await wait(()=>expect(server.service.projectTerminals.list(project.id)).toHaveLength(1));
    await wait(()=>expect(element('.project-shell-host .terminal-instance')).toBeTruthy());
    expect(server.service.publicState(false).projectTerminalStatus).toEqual({[project.id]:true});
    const run=server.service.projectTerminals.list(project.id)[0]!;
    const instance=element('.project-shell-host .terminal-instance');
    click('[data-terminal-float]');const floating=element('.floating-console');
    expect(floating.contains(instance)).toBe(true);click('#project-tab-board');
    expect(instance.isConnected).toBe(true);click('#project-tab-terminal');
    expect(floating.contains(instance)).toBe(true);click('[data-float="minimize"]');
    expect(element('.floating-console-body').hidden).toBe(true);click('[data-float="restore"]');


    expect(run.workspacePath).toBe(directory);
    const command=process.platform==='win32'?"Write-Output ('PROJECT_' + 'SHELL_OK'); (Get-Location).Path\r":"printf 'PROJECT_%s\\n' SHELL_OK; pwd\r";
    onInput(command);onResize({cols:120,rows:35});
    await wait(()=>expect(server.service.projectTerminals.get(project.id,run.id).run.terminalOutput).toContain('PROJECT_SHELL_OK'));
    await wait(()=>expect(element('.project-shell-host').textContent).toContain('PROJECT_SHELL_OK'));
    expect(element('.project-shell-host').textContent).toContain(directory);
    expect(floating.contains(instance)).toBe(true);click('[data-float="dock"]');expect(element('.project-shell-host .terminal-instance')).toBe(instance);
    expect(server.service.projectTerminals.get(project.id,run.id).run).toMatchObject({cols:120,rows:35});
    click('#project-tab-board');click('#project-tab-sessions');click('#project-tab-terminal');
    expect(element('.project-shell-host .terminal-instance')).toBe(instance);expect(opens).toBe(1);
    expect(server.service.snapshot().tasks).toHaveLength(0);expect(server.service.snapshot().runs).toHaveLength(0);
    const other=server.service.createProject({name:'Other project',repositoryPath:directory});
    const path=`/api/projects/${other.id}/terminals/${run.id}`;
    expect((await fetch(server.url+path)).status).toBe(404);
    expect((await fetch(server.url+path+'/input',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({data:'bad'})})).status).toBe(404);
    const invalid=await fetch(`${server.url}/api/projects/${project.id}/terminals/${run.id}/resize`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({cols:0,rows:30})});expect(invalid.status).toBe(400);
    await closeWindow(window, pageIdle);
    await mountRenderer({['aiws.project-tab.'+project.id]:'terminal'},useShellProbe);
    await wait(()=>expect(element('.project-shell-host').textContent).toContain('PROJECT_SHELL_OK'));
    expect(server.service.projectTerminals.list(project.id)).toHaveLength(1);
    click('[data-shell-close]');await wait(()=>expect(element('#modal').textContent).toContain('Tüm terminaller kapatılsın mı?'));click('#modal [data-action="close-modal"]');await wait(()=>expect(element('#modal').hasAttribute('open')).toBe(false));expect(server.service.projectTerminals.list(project.id)).toHaveLength(1);click('[data-shell-close]');await confirmDialog();await wait(()=>expect(server.service.projectTerminals.list(project.id)).toHaveLength(0));
    await wait(()=>expect(window.document.querySelector('.project-shell-host .terminal-instance')).toBeNull());
    click('[data-terminal-menu]');click('[data-terminal-open="shell"]');await wait(()=>expect(server.service.projectTerminals.list(project.id)).toHaveLength(1));
    await wait(()=>expect(element('.project-shell-host .terminal-instance')).toBeTruthy());
    const exitRun=server.service.projectTerminals.list(project.id)[0]!;onInput('exit\r');
    await wait(()=>expect(server.service.projectTerminals.get(project.id,exitRun.id).run.status).toBe('completed'));
    await wait(()=>expect(element('[data-shell-status]').textContent).toContain('Çıkış kodu: 0'));
  },30000);

  it('shows a project terminal in All projects only when picked from the + menu and hides it there without touching its project', async () => {
    class PaneProbe {
      target:HTMLElement|null=null;options={disableStdin:false};
      open(target:HTMLElement){this.target=target;}
      write(value:string){if(this.target)this.target.textContent=(this.target.textContent||'')+value;}
      reset(){if(this.target)this.target.textContent='';}
      onData(){} onResize(){} dispose(){} focus(){}
    }
    (window as unknown as {Terminal:unknown}).Terminal=PaneProbe;
    await createProject();const project=server.service.snapshot().projects[0]!;click('#project-tab-terminal');
    click('[data-terminal-menu]');click('[data-terminal-open="shell"]');
    await wait(()=>expect(server.service.projectTerminals.list(project.id)).toHaveLength(1));
    const run=server.service.projectTerminals.list(project.id)[0]!;
    await wait(()=>expect(element(`.project-terminal:not(.session-terminal) [data-terminal-pane="${run.id}"] .terminal-instance`)).toBeTruthy());
    const projectInstance=element(`.project-terminal:not(.session-terminal) [data-terminal-pane="${run.id}"] .terminal-instance`);
    // All projects loads no terminal by itself.
    click('#overview-nav');click('#overview-tab-terminal');
    const panes=()=>[...window.document.querySelectorAll('.session-terminal [data-terminal-pane]')].map(pane=>(pane as HTMLElement).dataset.terminalPane);
    await wait(()=>expect(element<HTMLElement>('.session-terminal [data-terminal-empty]').hidden).toBe(false));
    expect(panes()).toHaveLength(0);
    // The + menu offers the project's terminal; picking it shows it in a pane.
    click('.session-terminal [data-terminal-menu]');
    const item=element(`.session-terminal [data-terminal-open="terminal:${run.id}"]`);expect(item.getAttribute('aria-current')).toBe('false');expect(item.textContent).toContain('Renderer QA');
    click(`.session-terminal [data-terminal-open="terminal:${run.id}"]`);
    expect(panes()).toEqual([run.id]);expect(JSON.parse(window.localStorage.getItem('aiws.session-terminals-shown')!)).toEqual([run.id]);
    await wait(()=>expect(element(`.session-terminal [data-terminal-pane="${run.id}"] .terminal-instance`)).toBeTruthy());
    // Hiding the pane leaves the terminal running and offers it again in the menu.
    click(`.session-terminal [data-terminal-pane="${run.id}"] [data-terminal-hide]`);
    expect(panes()).toHaveLength(0);expect(window.document.querySelector('#modal[open]')).toBeNull();
    expect(JSON.parse(window.localStorage.getItem('aiws.session-terminals-shown')!)).toEqual([]);
    expect(server.service.projectTerminals.list(project.id)).toHaveLength(1);expect(server.service.projectTerminals.get(project.id,run.id).run.status).toBe('running');
    click('.session-terminal [data-terminal-menu]');expect(element(`.session-terminal [data-terminal-open="terminal:${run.id}"]`).getAttribute('aria-current')).toBe('false');click('.session-terminal [data-terminal-menu]');
    // The project's own workspace keeps its pane and terminal view.
    click(`[data-project="${project.id}"]`);click('#project-tab-terminal');
    expect(element(`.project-terminal:not(.session-terminal) [data-terminal-pane="${run.id}"] .terminal-instance`)).toBe(projectInstance);
    // A reload keeps it hidden in All projects.
    await closeWindow(window, pageIdle);await mountRenderer();
    click('#overview-nav');click('#overview-tab-terminal');
    await wait(()=>expect(element<HTMLElement>('.session-terminal [data-terminal-empty]').hidden).toBe(false));expect(panes()).toHaveLength(0);
    await server.service.projectTerminals.remove(project.id,run.id);
  },30000);

  it('resumes a conversation from terminal quick history without creating a task', async () => {
    const { proof }=fakeAgentCli(directory,['codex']);
    const family=seedCodexAgentFamily(join(directory,'codex-history'),directory);
    await server.service.projectTerminals.agents(true);
    await createProject();const project=server.service.snapshot().projects[0]!;click('#project-tab-terminal');
    const selector='[data-terminal-quick] [data-terminal-open="agent:codex"]';
    await wait(()=>expect(element(selector)).toBeTruthy());
    const history=()=>element(selector).dispatchEvent(new window.MouseEvent('contextmenu',{bubbles:true,cancelable:true}) as unknown as Event);
    const row='.file-context-menu button:not(:disabled)';
    expect(history()).toBe(false);
    await wait(()=>expect(element(row).textContent).toContain('Delegate five independent checks.'));
    click(row);
    await wait(()=>expect(server.service.projectTerminals.list(project.id)[0]?.sessionId).toBe(family.rootId));
    await wait(async()=>expect(JSON.parse(await readFile(proof('codex'),'utf8')).args.slice(0,2)).toEqual(['resume',family.rootId]));
    const requests=vi.spyOn(window,'fetch');
    element(selector).dispatchEvent(new window.KeyboardEvent('keydown',{key:'F10',shiftKey:true,bubbles:true,cancelable:true}) as unknown as Event);
    await wait(()=>expect(element(row).textContent).toContain('Delegate five independent checks.'));
    click(row);
    expect(requests.mock.calls.some(([url,init])=>String(url).endsWith('/terminals')&&init?.method==='POST')).toBe(false);
    expect(server.service.projectTerminals.list(project.id)).toHaveLength(1);
    expect(server.service.snapshot().tasks).toHaveLength(0);
  },30000);

  it('opens shells and agent CLIs as grid panes, shows exits, restarts, renames, docks panes by dragging their headers and closes them', async () => {
    const inputs=new Map<HTMLElement,(value:string)=>void>();
    class TabProbe {
      target:HTMLElement|null=null;options={disableStdin:false};
      open(target:HTMLElement){this.target=target;}
      write(value:string){if(this.target)this.target.textContent=(this.target.textContent||'')+value;}
      reset(){if(this.target)this.target.textContent='';}
      onData(callback:(value:string)=>void){queueMicrotask(()=>{if(this.target)inputs.set(this.target.closest('[data-terminal-pane]') as HTMLElement,callback);});}
      onResize(){} dispose(){} focus(){}
    }
    (window as unknown as {Terminal:unknown}).Terminal=TabProbe;
    const bin=join(directory,'agent-bin');await mkdir(bin);const script=join(bin,'agent.cjs');
    await writeFile(script,'process.stdin.setRawMode(true);process.stdout.write("CODEX_TUI_READY\\r\\n");process.stdin.on("data",d=>{if(d.toString().includes("q"))process.exit(4);process.stdout.write("HEARD:"+d.toString().trim()+"\\r\\n");});');
    if(process.platform==='win32')await writeFile(join(bin,'codex.cmd'),'@echo off\r\n"'+process.execPath+'" "'+script+'"\r\n');
    else await writeFile(join(bin,'codex'),'#!/bin/sh\nexec "'+process.execPath+'" "'+script+'"\n',{mode:0o755});
    const pathKey=Object.keys(process.env).find(key=>key.toLowerCase()==='path')||'PATH';vi.stubEnv(pathKey,bin+delimiter+(process.env[pathKey]||''));
    await server.service.projectTerminals.agents(true);
    await createProject();const project=server.service.snapshot().projects[0]!;click('#project-tab-terminal');
    await wait(()=>expect(element('[data-terminal-empty]').hidden).toBe(false));
    await wait(()=>expect(element('[data-terminal-empty] [data-terminal-open="agent:codex"]')).toBeTruthy());
    expect(window.document.querySelector('[data-terminal-tabs]')).toBeNull();expect(window.document.querySelector('[data-terminal-split]')).toBeNull();
    click('[data-terminal-empty] [data-terminal-open="shell"]');
    await wait(()=>expect(window.document.querySelectorAll('[data-terminal-title]')).toHaveLength(1));
    expect(element<HTMLElement>('[data-terminal-empty]').hidden).toBe(true);
    element('[data-terminal-quick] [data-terminal-open="shell"]').dispatchEvent(new window.MouseEvent('contextmenu',{bubbles:true,cancelable:true}) as unknown as Event);
    click('.file-context-menu button:not(:disabled)');
    expect(server.service.projectTerminals.list(project.id)).toHaveLength(1);
    // The + menu lists the shell and the agent CLIs found on PATH.
    click('[data-terminal-menu]');expect(element<HTMLElement>('[data-terminal-menu-list]').hidden).toBe(false);expect(element('[data-terminal-menu]').getAttribute('aria-expanded')).toBe('true');
    expect(window.document.querySelectorAll('[data-terminal-menu-list] [role="menuitem"]').length).toBeGreaterThanOrEqual(3);
    click('[data-terminal-menu-list] [data-terminal-open="agent:codex"]');
    expect(element<HTMLElement>('[data-terminal-menu-list]').hidden).toBe(true);
    await wait(()=>expect(server.service.projectTerminals.list(project.id)).toHaveLength(2));
    const [shell,agent]=server.service.projectTerminals.list(project.id) as Array<{id:string;terminalKind:string;provider:string;title:string}>;
    expect(agent).toMatchObject({terminalKind:'agent',provider:'codex',title:'Codex'});expect(shell).toMatchObject({terminalKind:'shell'});
    await wait(()=>expect(element(`[data-terminal-title="${agent!.id}"]`).getAttribute('aria-current')).toBe('true'));
    expect(element(`[data-terminal-title="${agent!.id}"]`).textContent).toContain('Codex');
    // A running agent CLI can turn its conversation into a task; a shell cannot.
    expect(element(`[data-terminal-pane="${agent!.id}"] [data-terminal-task]`)).toBeTruthy();expect(window.document.querySelector(`[data-terminal-pane="${shell!.id}"] [data-terminal-task]`)).toBeNull();expect(element(`[data-terminal-title="${agent!.id}"] .terminal-icon img`)).toBeTruthy();
    await wait(()=>expect(element(`[data-terminal-pane="${agent!.id}"]`).textContent).toContain('CODEX_TUI_READY'));
    // A running terminal needs no status line; only loading, errors and exits are reported there.
    expect(element('[data-shell-status]').textContent).toBe('');
    // Every terminal is shown: the new one opens to the right of the focused one.
    expect(element<HTMLElement>(`[data-terminal-pane="${shell!.id}"]`).hidden).toBe(false);expect(element<HTMLElement>(`[data-terminal-pane="${agent!.id}"]`).hidden).toBe(false);
    expect([...element('[data-terminal-grid] > .split-row').children].map(child=>(child as HTMLElement).dataset.terminalPane||child.className)).toEqual([shell!.id,'split-resizer',agent!.id]);
    // Talk to the agent, then let it exit: the tab and pane show the exit code and offer a restart.
    const agentPane=element(`[data-terminal-pane="${agent!.id}"]`);await wait(()=>expect(inputs.get(agentPane)).toBeTruthy());
    inputs.get(agentPane)!('hello\r');await wait(()=>expect(agentPane.textContent).toContain('HEARD:hello'));
    inputs.get(agentPane)!('q');
    await wait(()=>expect(element<HTMLElement>(`[data-terminal-pane="${agent!.id}"] .terminal-exit-bar`).hidden).toBe(false));
    expect(element(`[data-terminal-pane="${agent!.id}"] .terminal-exit-bar`).textContent).toContain('Çıkış kodu: 4');
    expect(element(`[data-terminal-title="${agent!.id}"] .terminal-dot`).classList.contains('failed')).toBe(true);
    click(`[data-terminal-pane="${agent!.id}"] [data-terminal-restart]`);
    await wait(()=>expect(server.service.projectTerminals.get(project.id,agent!.id).run.status).toBe('running'));
    await wait(()=>expect(element<HTMLElement>(`[data-terminal-pane="${agent!.id}"] .terminal-exit-bar`).hidden).toBe(true));
    await wait(()=>expect(agentPane.textContent!.split('CODEX_TUI_READY').length).toBe(3));
    // Rename inline with F2 on the title (a double-click on the header shows the terminal in full view instead).
    element(`[data-terminal-title="${agent!.id}"]`).dispatchEvent(new window.KeyboardEvent('keydown',{key:'F2',bubbles:true,cancelable:true}) as unknown as Event);
    const rename=element<HTMLInputElement>('.terminal-rename');
    // The rename input lives outside any button element so pressing Space types a space instead of activating the title button.
    expect(rename.closest('button')).toBeNull();
    rename.dispatchEvent(new window.KeyboardEvent('keydown',{key:' ',code:'Space',bubbles:true,cancelable:true}) as unknown as Event);
    rename.dispatchEvent(new window.KeyboardEvent('keyup',{key:' ',code:'Space',bubbles:true,cancelable:true}) as unknown as Event);
    expect(window.document.querySelector('.terminal-rename')).toBe(rename);
    rename.value='Reviewer logs';rename.dispatchEvent(new window.KeyboardEvent('keydown',{key:'Enter',bubbles:true}) as unknown as Event);
    await wait(()=>expect(server.service.projectTerminals.get(project.id,agent!.id).run.title).toBe('Reviewer logs'));
    await wait(()=>expect(element(`[data-terminal-title="${agent!.id}"]`).textContent).toContain('Reviewer logs'));
    expect(element(`[data-terminal-title="${agent!.id}"]`).tagName).toBe('BUTTON');
    // Keyboard: Ctrl+PageUp moves to the previous terminal.
    window.document.body.dispatchEvent(new window.KeyboardEvent('keydown',{key:'PageUp',ctrlKey:true,bubbles:true,cancelable:true}) as unknown as Event);
    await wait(()=>expect(element(`[data-terminal-title="${shell!.id}"]`).getAttribute('aria-current')).toBe('true'));
    expect(element(`[data-terminal-pane="${shell!.id}"]`).classList.contains('focused')).toBe(true);expect(element(`[data-terminal-pane="${agent!.id}"]`).classList.contains('focused')).toBe(false);
    // Dragging the agent's header onto the lower half of the shell docks it below the shell.
    const stage=element('[data-terminal-stage]'),shellPane=element(`[data-terminal-pane="${shell!.id}"]`),agentHead=element(`[data-terminal-pane="${agent!.id}"] .terminal-pane-head`);
    const box=(left:number,top:number,width:number,height:number)=>()=>({left,top,width,height,right:left+width,bottom:top+height,x:left,y:top,toJSON(){}}) as DOMRect;
    stage.getBoundingClientRect=box(0,0,1000,600);shellPane.getBoundingClientRect=box(0,0,500,600);
    const elementFromPoint=vi.spyOn(window.document,'elementFromPoint').mockImplementation(((x:number)=>x<500?shellPane.querySelector('.terminal-host'):agentHead) as never);
    const drag=(type:string,clientX:number,clientY:number)=>agentHead.dispatchEvent(new window.PointerEvent(type,{pointerId:3,button:0,clientX,clientY,bubbles:true,cancelable:true}) as unknown as Event);
    drag('pointerdown',750,14);drag('pointermove',600,200);drag('pointermove',250,520);
    expect(element<HTMLElement>('.split-drop').hidden).toBe(false);expect(element('.split-drop').getAttribute('data-side')).toBe('bottom');
    expect(element<HTMLElement>('.split-drop').style.transform).toContain('300px');expect(window.document.documentElement.classList.contains('split-dragging')).toBe(true);
    drag('pointerup',250,520);elementFromPoint.mockRestore();await new Promise(resolve=>setTimeout(resolve,0));
    expect(element<HTMLElement>('.split-drop').hidden).toBe(true);expect(window.document.documentElement.classList.contains('split-dragging')).toBe(false);
    expect([...element('[data-terminal-grid] > .split-column').children].map(child=>(child as HTMLElement).dataset.terminalPane||child.className)).toEqual([shell!.id,'split-resizer',agent!.id]);
    expect(element(`[data-terminal-title="${agent!.id}"]`).getAttribute('aria-current')).toBe('true');
    expect(JSON.parse(window.localStorage.getItem('aiws.terminal-layout.'+project.id)!)).toMatchObject({dir:'column',children:[{id:shell!.id},{id:agent!.id}]});
    // Escape cancels a drag without moving anything.
    drag('pointerdown',750,14);drag('pointermove',600,200);window.dispatchEvent(new window.KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}) as unknown as Event);drag('pointerup',600,200);
    expect(element('[data-terminal-grid] > .split').classList.contains('split-column')).toBe(true);
    // Closing a pane removes it at once and ends the agent's process.
    click(`[data-terminal-pane="${agent!.id}"] .terminal-pane-head [data-terminal-close]`);await confirmDialog();
    await wait(()=>expect(window.document.querySelector(`[data-terminal-pane="${agent!.id}"]`)).toBeNull());expect(window.document.querySelector('[data-terminal-grid] .split')).toBeNull();
    expect(JSON.parse(window.localStorage.getItem('aiws.terminal-layout.'+project.id)!)).toEqual({id:shell!.id});
    await wait(()=>expect(server.service.projectTerminals.list(project.id)).toHaveLength(1));
    click('[data-shell-close]');await confirmDialog();await wait(()=>expect(server.service.projectTerminals.list(project.id)).toHaveLength(0));
    await wait(()=>expect(element<HTMLElement>('[data-terminal-empty]').hidden).toBe(false));
    expect(server.service.snapshot().tasks).toHaveLength(0);expect(server.service.snapshot().runs).toHaveLength(0);
  },40000);
  it('docks project terminals to the left, right and bottom of the window by dragging or from the pane menu while the board keeps working, and restores the dock', async () => {
    let opens=0;
    class DockProbe {
      target:HTMLElement|null=null;options={disableStdin:false};
      open(target:HTMLElement){this.target=target;opens++;}
      write(value:string){if(this.target)this.target.textContent=(this.target.textContent||'')+value;}
      reset(){if(this.target)this.target.textContent='';}
      onData(){} onResize(){} dispose(){} focus(){}
    }
    const useProbe=()=>{(window as unknown as {Terminal:unknown}).Terminal=DockProbe;};useProbe();
    await createProject();const project=server.service.snapshot().projects[0]!;click('#project-tab-terminal');
    for(const count of [1,2]){click('[data-terminal-menu]');click('[data-terminal-open="shell"]');await wait(()=>expect(server.service.projectTerminals.list(project.id)).toHaveLength(count));}
    const [first,second]=server.service.projectTerminals.list(project.id).map(run=>run.id) as [string,string];
    await wait(()=>expect(window.document.querySelectorAll('[data-terminal-pane] .terminal-instance')).toHaveLength(2));
    const box=(left:number,top:number,width:number,height:number)=>()=>({left,top,width,height,right:left+width,bottom:top+height,x:left,y:top,toJSON(){}}) as DOMRect;
    element('#dock-frame').getBoundingClientRect=box(0,0,1600,900);
    const centerPanes=()=>[...window.document.querySelectorAll('.project-terminal [data-terminal-grid] [data-terminal-pane]')].map(pane=>pane.getAttribute('data-terminal-pane'));
    const sidePanes=(side:string)=>element<HTMLElement>(`#dock-${side}`).hidden?null:[...window.document.querySelectorAll(`#dock-${side} [data-terminal-pane]`)].map(pane=>pane.getAttribute('data-terminal-pane'));
    const menu=()=>[...window.document.querySelectorAll<HTMLButtonElement>('.file-context-menu button')].map(button=>({label:button.textContent,disabled:button.disabled}));
    const choose=(label:string)=>[...window.document.querySelectorAll<HTMLButtonElement>('.file-context-menu button')].find(item=>item.textContent===label)!.click();
    const saved=()=>JSON.parse(window.localStorage.getItem('aiws.terminal-dock.'+project.id)||'null');
    expect(centerPanes()).toEqual([first,second]);for(const side of ['left','right','bottom'])expect(sidePanes(side)).toBeNull();
    // The pane's layout button opens the pane menu with the dock sides; choosing one moves the terminal and its running view there.
    const secondInstance=element(`[data-terminal-pane="${second}"] .terminal-instance`);
    click(`[data-terminal-dock-menu="${second}"]`);
    expect(menu()).toEqual([{label:'Yeniden adlandır',disabled:false},{label:'Küçült',disabled:false},{label:'Tam görünüm',disabled:false},{label:'Sola yerleştir',disabled:false},{label:'Sağa yerleştir',disabled:false},{label:'Alta yerleştir',disabled:false},{label:'Terminal sekmesine geri al',disabled:true}]);
    choose('Sağa yerleştir');
    expect(sidePanes('right')).toEqual([second]);expect(centerPanes()).toEqual([first]);
    expect(element(`[data-terminal-pane="${second}"] .terminal-instance`)).toBe(secondInstance);expect(element('#dock-right').style.getPropertyValue('--dock-size')).toBe('420px');
    expect(saved()).toEqual({left:null,right:{id:second},bottom:null,size:{left:420,right:420,bottom:280}});
    // Shift+F10 on a pane title opens the same menu from the keyboard; Escape closes it.
    element(`[data-terminal-title="${first}"]`).dispatchEvent(new window.KeyboardEvent('keydown',{key:'F10',shiftKey:true,bubbles:true,cancelable:true}) as unknown as Event);
    expect(menu().map(item=>item.label)).toEqual(['Yeniden adlandır','Küçült','Tam görünüm','Sola yerleştir','Sağa yerleştir','Alta yerleştir','Terminal sekmesine geri al']);
    element('.file-context-menu').dispatchEvent(new window.KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}) as unknown as Event);expect(window.document.querySelector('.file-context-menu')).toBeNull();
    // Dragging a pane by its header shows the dock guides; releasing over the left guide docks it on the left.
    const rect=vi.spyOn(window.HTMLElement.prototype,'getBoundingClientRect').mockImplementation(function(this:HTMLElement){return this.dataset.dockGuide==='left'?box(12,428,44,44)():box(0,0,0,0)();} as never);
    const head=element(`[data-terminal-pane="${first}"] .terminal-pane-head`);
    const drag=(type:string,clientX:number,clientY:number)=>head.dispatchEvent(new window.PointerEvent(type,{pointerId:7,button:0,clientX,clientY,bubbles:true,cancelable:true}) as unknown as Event);
    drag('pointerdown',100,14);drag('pointermove',200,200);
    expect(element<HTMLElement>('.dock-guides').hidden).toBe(false);expect(element<HTMLElement>('[data-dock-guide="center"]').hidden).toBe(true);
    drag('pointermove',30,450);expect(element('[data-dock-guide="left"]').classList.contains('active')).toBe(true);expect(element<HTMLElement>('.split-drop').hidden).toBe(false);
    drag('pointerup',30,450);rect.mockRestore();await new Promise(resolve=>setTimeout(resolve,0));
    expect(element<HTMLElement>('.dock-guides').hidden).toBe(true);expect(sidePanes('left')).toEqual([first]);expect(centerPanes()).toEqual([]);
    // With every terminal docked, the Terminal tab says where they are.
    expect(element<HTMLElement>('.project-terminal [data-terminal-empty]').hidden).toBe(false);expect(element('.project-terminal [data-terminal-empty]').textContent).toContain('Terminaller pencerenin kenarlarında');
    // The board works in the middle while the docked terminals stay on screen with their views.
    click('#project-tab-board');
    expect(element('#board [data-drop-status="backlog"]')).toBeTruthy();expect(sidePanes('left')).toEqual([first]);expect(sidePanes('right')).toEqual([second]);
    expect(element(`#dock-right [data-terminal-pane="${second}"] .terminal-instance`)).toBe(secondInstance);expect(opens).toBe(2);
    click('#create-task');await wait(()=>expect(element('#modal').hasAttribute('open')).toBe(true));click('#close-modal');
    // A dock side's inner edge resizes it with the arrow keys, and the size is saved.
    const edge=element('#dock-right .dock-resizer');expect(edge.getAttribute('role')).toBe('separator');
    edge.dispatchEvent(new window.KeyboardEvent('keydown',{key:'ArrowLeft',bubbles:true,cancelable:true}) as unknown as Event);
    expect(element('#dock-right').style.getPropertyValue('--dock-size')).toBe('444px');expect(saved().size.right).toBe(444);
    // A smaller window clamps the side to its share at once, and keeps the saved size for a larger window.
    element('#dock-frame').getBoundingClientRect=box(0,0,600,700);window.dispatchEvent(new window.Event('resize') as unknown as Event);
    await wait(()=>expect(element('#dock-right').style.getPropertyValue('--dock-size')).toBe('360px'));expect(saved().size.right).toBe(444);
    element('#dock-frame').getBoundingClientRect=box(0,0,1600,900);window.dispatchEvent(new window.Event('resize') as unknown as Event);
    await wait(()=>expect(element('#dock-right').style.getPropertyValue('--dock-size')).toBe('444px'));
    // Shortcuts reach a docked terminal outside the Terminal tab: Ctrl+PageDown moves the focus to the next terminal.
    element(`#dock-left [data-terminal-title="${first}"]`).dispatchEvent(new window.KeyboardEvent('keydown',{key:'PageDown',ctrlKey:true,bubbles:true,cancelable:true}) as unknown as Event);
    await wait(()=>expect(element(`[data-terminal-title="${second}"]`).getAttribute('aria-current')).toBe('true'));
    // All projects has no dock; coming back to the project shows it again.
    click('#overview-nav');expect(sidePanes('left')).toBeNull();expect(sidePanes('right')).toBeNull();
    click(`[data-project="${project.id}"]`);expect(sidePanes('left')).toEqual([first]);
    // A reload brings the dock back around the board.
    const kept=Object.fromEntries(['aiws.terminal-dock.'+project.id,'aiws.terminal-layout.'+project.id,'aiws.project-tab.'+project.id].map(key=>[key,window.localStorage.getItem(key)]).filter(([,value])=>value!==null)) as Record<string,string>;
    await closeWindow(window,pageIdle);await mountRenderer(kept,useProbe);
    await wait(()=>{expect(sidePanes('left')).toEqual([first]);expect(sidePanes('right')).toEqual([second]);});
    expect(element('#project-tab-board').getAttribute('aria-selected')).toBe('true');expect(saved().size.right).toBe(444);
    await wait(()=>expect(element(`#dock-right [data-terminal-pane="${second}"] .terminal-instance`)).toBeTruthy());
    // The bottom side sits under the middle area; taking a terminal back to the Terminal tab outside it says so, and the emptied side closes.
    click(`[data-terminal-dock-menu="${second}"]`);choose('Alta yerleştir');
    expect(sidePanes('bottom')).toEqual([second]);expect(sidePanes('right')).toBeNull();expect(element('#dock-bottom').previousElementSibling?.id).toBe('dock-right');
    click(`[data-terminal-dock-menu="${second}"]`);choose('Terminal sekmesine geri al');
    expect(element('#toast').textContent).toBe('Terminal, Terminal sekmesine geri alındı.');expect(sidePanes('bottom')).toBeNull();
    click('#project-tab-terminal');expect(centerPanes()).toEqual([second]);expect(sidePanes('left')).toEqual([first]);
    expect(saved()).toMatchObject({left:{id:first},right:null,bottom:null});
    // Closing a docked terminal closes its side.
    click(`[data-terminal-pane="${first}"] [data-terminal-close]`);await confirmDialog();
    await wait(()=>expect(sidePanes('left')).toBeNull());expect(saved()).toMatchObject({left:null});
    await wait(()=>expect(server.service.projectTerminals.list(project.id)).toHaveLength(1));
    await server.service.projectTerminals.remove(project.id,second);
  },40000);
  it('minimizes terminals to a tray and restores them, shows one terminal in full view on a header double-click, and keeps minimized terminals across a reload', async () => {
    let opens=0;
    class ViewProbe {
      target:HTMLElement|null=null;options={disableStdin:false};
      open(target:HTMLElement){this.target=target;opens++;}
      write(value:string){if(this.target)this.target.textContent=(this.target.textContent||'')+value;}
      reset(){if(this.target)this.target.textContent='';}
      onData(){} onResize(){} dispose(){} focus(){}
    }
    const useProbe=()=>{(window as unknown as {Terminal:unknown}).Terminal=ViewProbe;};useProbe();
    await createProject();const project=server.service.snapshot().projects[0]!;click('#project-tab-terminal');
    for(const count of [1,2,3]){click('[data-terminal-menu]');click('[data-terminal-open="shell"]');await wait(()=>expect(server.service.projectTerminals.list(project.id)).toHaveLength(count));}
    const [first,second,third]=server.service.projectTerminals.list(project.id).map(run=>run.id) as [string,string,string];
    await wait(()=>expect(window.document.querySelectorAll('[data-terminal-pane] .terminal-instance')).toHaveLength(3));
    const key=(id:string)=>({press:(name:string,options:Record<string,boolean>={})=>element(id).dispatchEvent(new window.KeyboardEvent('keydown',{key:name,bubbles:true,cancelable:true,...options}) as unknown as Event)});
    const centerPanes=()=>[...window.document.querySelectorAll('.project-terminal [data-terminal-grid] [data-terminal-pane]')].map(pane=>pane.getAttribute('data-terminal-pane'));
    const chips=(root='.project-terminal')=>[...window.document.querySelectorAll(`${root} [data-terminal-tray] [data-terminal-restore]`)].map(chip=>chip.getAttribute('data-terminal-restore'));
    const current=()=>[first,second,third].find(id=>window.document.querySelector(`[data-terminal-title="${id}"]`)?.getAttribute('aria-current')==='true');
    const menu=()=>[...window.document.querySelectorAll<HTMLButtonElement>('.file-context-menu button')].map(button=>({label:button.textContent,disabled:button.disabled}));
    const choose=(label:string)=>[...window.document.querySelectorAll<HTMLButtonElement>('.file-context-menu button')].find(item=>item.textContent===label)!.click();
    const layoutKey='aiws.terminal-layout.'+project.id,minimizedKey=layoutKey+'.minimized';
    const savedMinimized=()=>JSON.parse(window.localStorage.getItem(minimizedKey)||'null');
    expect(centerPanes()).toEqual([first,second,third]);expect(element<HTMLElement>('.project-terminal [data-terminal-tray]').hidden).toBe(true);
    const layout=window.localStorage.getItem(layoutKey);
    // The header's minimize button puts the terminal into the stage's tray; the saved layout keeps its place.
    const secondInstance=element(`[data-terminal-pane="${second}"] .terminal-instance`);
    expect(element(`[data-terminal-minimize="${second}"]`).getAttribute('aria-label')).toContain('terminalini küçült');
    click(`[data-terminal-minimize="${second}"]`);
    expect(centerPanes()).toEqual([first,third]);expect(chips()).toEqual([second]);expect(element<HTMLElement>('.project-terminal [data-terminal-tray]').hidden).toBe(false);
    expect(element(`[data-terminal-restore="${second}"]`).getAttribute('title')).toContain('Çalışıyor');expect(secondInstance.isConnected).toBe(false);
    expect(savedMinimized()).toEqual([second]);expect(window.localStorage.getItem(layoutKey)).toBe(layout);
    // A minimized terminal keeps running and its view keeps receiving output.
    server.service.projectTerminals.input(project.id,second,{data:process.platform==='win32'?'Write-Output ("MARK"+(6*7))\r':'echo MARK$((6*7))\r'});
    await wait(()=>expect(secondInstance.textContent).toContain('MARK42'));expect(server.service.projectTerminals.get(project.id,second).run.status).toBe('running');
    // Clicking its chip restores it in its place with the same view, and focuses it.
    click(`[data-terminal-restore="${second}"]`);
    expect(centerPanes()).toEqual([first,second,third]);expect(chips()).toEqual([]);expect(element<HTMLElement>('.project-terminal [data-terminal-tray]').hidden).toBe(true);
    expect(element(`[data-terminal-pane="${second}"] .terminal-instance`)).toBe(secondInstance);expect(opens).toBe(3);expect(current()).toBe(second);expect(savedMinimized()).toBeNull();
    // Keyboard: Shift+F10 on a title opens the pane menu, which minimizes; the focus moves to the nearest shown terminal.
    key(`[data-terminal-title="${first}"]`).press('F10',{shiftKey:true});
    expect(menu()).toEqual([{label:'Yeniden adlandır',disabled:false},{label:'Küçült',disabled:false},{label:'Tam görünüm',disabled:false},{label:'Sola yerleştir',disabled:false},{label:'Sağa yerleştir',disabled:false},{label:'Alta yerleştir',disabled:false},{label:'Terminal sekmesine geri al',disabled:true}]);
    choose('Küçült');expect(chips()).toEqual([first]);expect(current()).toBe(second);
    // Ctrl+PageDown skips minimized terminals; a chip has the same menu, with Restore.
    key('body').press('PageDown',{ctrlKey:true});expect(current()).toBe(third);key('body').press('PageDown',{ctrlKey:true});expect(current()).toBe(second);
    key(`[data-terminal-restore="${first}"]`).press('F10',{shiftKey:true});
    expect(menu().slice(0,3)).toEqual([{label:'Yeniden adlandır',disabled:true},{label:'Geri aç',disabled:false},{label:'Tam görünüm',disabled:false}]);
    element('.file-context-menu').dispatchEvent(new window.KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}) as unknown as Event);
    // With every terminal minimized, the stage says so above the tray.
    click(`[data-terminal-minimize="${second}"]`);click(`[data-terminal-minimize="${third}"]`);
    expect(centerPanes()).toEqual([]);expect(chips()).toEqual([first,second,third]);
    expect(element<HTMLElement>('.project-terminal [data-terminal-empty]').hidden).toBe(false);expect(element('.project-terminal [data-terminal-empty]').textContent).toContain('Terminaller küçültüldü');
    // A reload keeps them minimized; their views open only when restored, with the output they got meanwhile.
    const kept=Object.fromEntries([layoutKey,minimizedKey,'aiws.project-tab.'+project.id].map(name=>[name,window.localStorage.getItem(name)]).filter(([,value])=>value!==null)) as Record<string,string>;
    await closeWindow(window,pageIdle);opens=0;await mountRenderer(kept,useProbe);
    await wait(()=>expect(chips()).toEqual([first,second,third]));expect(centerPanes()).toEqual([]);expect(opens).toBe(0);
    click(`[data-terminal-restore="${second}"]`);
    await wait(()=>expect(element(`[data-terminal-pane="${second}"] .terminal-instance`).textContent).toContain('MARK42'));expect(opens).toBe(1);
    click(`[data-terminal-restore="${first}"]`);click(`[data-terminal-restore="${third}"]`);
    await wait(()=>expect(centerPanes()).toEqual([first,second,third]));expect(window.localStorage.getItem(layoutKey)).toBe(layout);expect(savedMinimized()).toBeNull();
    // A double-click on a header shows only that terminal in full view over the content area; the others keep running.
    const head=(id:string)=>element(`[data-terminal-pane="${id}"] .terminal-pane-head`);
    head(second).querySelector('.terminal-pane-grip')!.dispatchEvent(new window.MouseEvent('dblclick',{bubbles:true,cancelable:true}) as unknown as Event);
    expect(element<HTMLElement>('#terminal-zoom').hidden).toBe(false);expect(element('#dock-frame').classList.contains('terminal-zoomed')).toBe(true);
    expect(element(`#terminal-zoom [data-terminal-pane="${second}"]`)).toBeTruthy();expect(centerPanes()).toEqual([first,third]);
    expect(element(`[data-terminal-zoom="${second}"]`).getAttribute('aria-pressed')).toBe('true');expect(current()).toBe(second);
    // Another double-click, on the title too, brings the layout back unchanged.
    element(`[data-terminal-title="${second}"]`).dispatchEvent(new window.MouseEvent('dblclick',{bubbles:true,cancelable:true}) as unknown as Event);
    expect(element<HTMLElement>('#terminal-zoom').hidden).toBe(true);expect(element('#dock-frame').classList.contains('terminal-zoomed')).toBe(false);
    expect(centerPanes()).toEqual([first,second,third]);expect(window.localStorage.getItem(layoutKey)).toBe(layout);
    // Ctrl+Shift+Enter does the same from the keyboard; Ctrl+PageDown moves full view to the next terminal; Escape on the header ends it.
    key('body').press('Enter',{ctrlKey:true,shiftKey:true});expect(element(`#terminal-zoom [data-terminal-pane="${second}"]`)).toBeTruthy();
    key('body').press('PageDown',{ctrlKey:true});expect(element(`#terminal-zoom [data-terminal-pane="${third}"]`)).toBeTruthy();expect(centerPanes()).toEqual([first,second]);
    key(`[data-terminal-title="${third}"]`).press('Escape');expect(element<HTMLElement>('#terminal-zoom').hidden).toBe(true);expect(centerPanes()).toEqual([first,second,third]);
    // Full view belongs to its tab: leaving the tab brings the layout back.
    click(`[data-terminal-zoom="${first}"]`);expect(element(`#terminal-zoom [data-terminal-pane="${first}"]`)).toBeTruthy();
    click('#project-tab-board');expect(element<HTMLElement>('#terminal-zoom').hidden).toBe(true);
    click('#project-tab-terminal');expect(centerPanes()).toEqual([first,second,third]);expect(element<HTMLElement>('#terminal-zoom').hidden).toBe(true);
    // A docked terminal minimizes into its side's tray, which collapses the side, and goes to full view the same way.
    element('#dock-frame').getBoundingClientRect=()=>({left:0,top:0,width:1600,height:900,right:1600,bottom:900,x:0,y:0,toJSON(){}}) as DOMRect;
    click(`[data-terminal-dock-menu="${third}"]`);choose('Sağa yerleştir');expect(element(`#dock-right [data-terminal-pane="${third}"]`)).toBeTruthy();
    click(`[data-terminal-minimize="${third}"]`);
    expect(chips('#dock-right')).toEqual([third]);expect(element('#dock-right').classList.contains('collapsed')).toBe(true);expect(element('#dock-right').style.getPropertyValue('--dock-size')).toBe('');
    expect(element('#dock-right .terminal-stage').classList.contains('tray-only')).toBe(true);expect(element<HTMLElement>('#dock-right').hidden).toBe(false);
    click(`[data-terminal-restore="${third}"]`);
    expect(element('#dock-right').classList.contains('collapsed')).toBe(false);expect(element('#dock-right').style.getPropertyValue('--dock-size')).toBe('420px');
    head(third).dispatchEvent(new window.MouseEvent('dblclick',{bubbles:true,cancelable:true}) as unknown as Event);
    expect(element(`#terminal-zoom [data-terminal-pane="${third}"]`)).toBeTruthy();expect(window.document.querySelector(`#dock-right [data-terminal-pane="${third}"]`)).toBeNull();
    click(`[data-terminal-zoom="${third}"]`);expect(element(`#dock-right [data-terminal-pane="${third}"]`)).toBeTruthy();
    // Rename stays reachable: from the pane menu, and by clicking the focused terminal's title once (not twice).
    element(`[data-terminal-pane="${first}"] .terminal-pane-head`).dispatchEvent(new window.MouseEvent('contextmenu',{bubbles:true,cancelable:true,clientX:20,clientY:20}) as unknown as Event);
    choose('Yeniden adlandır');expect(element<HTMLInputElement>(`[data-terminal-title="${first}"] .terminal-rename`)).toBeTruthy();
    element('.terminal-rename').dispatchEvent(new window.KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}) as unknown as Event);
    await wait(()=>expect(window.document.querySelector('.terminal-rename')).toBeNull());
    const press=(detail:number)=>{const title=element(`[data-terminal-title="${first}"]`);for(const type of ['pointerdown','pointerup'])title.dispatchEvent(new window.PointerEvent(type,{bubbles:true,button:0}) as unknown as Event);title.dispatchEvent(new window.MouseEvent('click',{bubbles:true,detail}) as unknown as Event);};
    press(1);expect(current()).toBe(first);press(1);
    expect(window.document.querySelector('.terminal-rename')).toBeNull();await wait(()=>expect(element(`[data-terminal-title="${first}"] .terminal-rename`)).toBeTruthy());
    element('.terminal-rename').dispatchEvent(new window.KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}) as unknown as Event);
    await wait(()=>expect(window.document.querySelector('.terminal-rename')).toBeNull());
    // A real double-click on the focused terminal's title (two clicks, then dblclick) shows full view and renames nothing.
    press(1);press(2);element(`[data-terminal-title="${first}"]`).dispatchEvent(new window.MouseEvent('dblclick',{bubbles:true,cancelable:true}) as unknown as Event);
    expect(element(`#terminal-zoom [data-terminal-pane="${first}"]`)).toBeTruthy();await new Promise(resolve=>setTimeout(resolve,700));expect(window.document.querySelector('.terminal-rename')).toBeNull();
    click(`[data-terminal-zoom="${first}"]`);expect(element<HTMLElement>('#terminal-zoom').hidden).toBe(true);
    for(const id of [first,second,third])await server.service.projectTerminals.remove(project.id,id);
  },60000);
  it('renders actual PTY output, accepts raw terminal input, and explicitly completes through the task UI', async () => {
    let onInput!: (value:string)=>void,onResize!: (size:{cols:number;rows:number})=>void,onTerminalScroll=()=>{},onWriteParsed=()=>{},opens=0,fits=0;const activeBuffer={viewportY:0,baseY:0};
    class TerminalProbe{target:HTMLElement|null=null;buffer={active:activeBuffer};constructor(readonly options:unknown){}open(target:HTMLElement){this.target=target;opens++;}write(value:string){if(this.target)this.target.textContent=(this.target.textContent||'')+value;queueMicrotask(()=>onWriteParsed());}reset(){if(this.target)this.target.textContent='';}onData(callback:(value:string)=>void){onInput=callback;}onResize(callback:(size:{cols:number;rows:number})=>void){onResize=callback;}onScroll(callback:()=>void){onTerminalScroll=callback;return {dispose(){}};}onWriteParsed(callback:()=>void){onWriteParsed=callback;return {dispose(){}};}scrollToBottom(){activeBuffer.viewportY=activeBuffer.baseY;onTerminalScroll();}dispose(){}focus(){}}
    (window as unknown as {Terminal:unknown}).Terminal=TerminalProbe;
    (window as unknown as {FitAddon:unknown}).FitAddon={FitAddon:class{fit(){fits++;}}};
    (TerminalProbe.prototype as unknown as {loadAddon:()=>void}).loadAddon=()=>{};
    const agent=server.service.catalog.createAgent({name:'Interactive profile',provider:'command',terminalMode:'pty',command:{executable:process.execPath,args:['-e','process.stdin.setRawMode(true);console.log("PTY_READY");process.stdin.on("data",d=>{if(d.toString().includes("unique-input-42"))console.log("PTY_ACK_42")});setInterval(()=>{},1000)']}});
    await createProject();click('#create-task');input('#field-title','Interactive terminal fixture');input('#field-agentId',agent.id);element('#field-agentId').dispatchEvent(new window.Event('change',{bubbles:true}) as unknown as Event);
    submit('#modal form');
    await wait(()=>expect(server.service.snapshot().tasks).toHaveLength(1));const task=server.service.snapshot().tasks[0]!;
    expect(task.terminalMode).toBeUndefined();await wait(()=>expect(element('#modal').hasAttribute('open')).toBe(false));
    // The dialog closes on the POST response; the card comes with the next state broadcast, so it may not be on the board yet.
    await wait(()=>expect(window.document.querySelector(`[data-open-task="${task.id}"]`)).not.toBeNull());click(`[data-open-task="${task.id}"]`);server.service.startTask(server.service.snapshot().tasks[0]!.id);
    await wait(()=>expect(server.service.terminal(server.service.snapshot().runs[0]?.id??'missing').output).toContain('PTY_READY'));
    await wait(()=>expect(window.document.querySelector(`[data-open-task="${task.id}"]`)).not.toBeNull());click(`[data-open-task="${task.id}"]`);expect(element('[data-detail-tab="console"]').getAttribute('aria-selected')).toBe('true');await consoleMounted();expect(element<HTMLElement>('.cv-scroll').hidden).toBe(false);expect(element<HTMLElement>('.cv-native-terminal').hidden).toBe(true);click('[data-detail-tab="terminal"]');
    await wait(()=>expect(element('.cv-terminal-host').textContent).toContain('PTY_READY'));
    const run=server.service.snapshot().runs[0]!;
    const terminalInstance=element('.cv-terminal-host .terminal-instance');expect(opens).toBe(1);activeBuffer.baseY=40;activeBuffer.viewportY=5;onTerminalScroll();expect(element('.cv-unread').textContent).toBe('En alta in ↓');onInput('unique-input-42\r');onResize({cols:120,rows:35});await wait(()=>expect(server.service.terminal(run.id)).toMatchObject({cols:120,rows:35,interactive:true}));
    await wait(()=>expect(element('.cv-terminal-host').textContent).toContain('PTY_ACK_42'));
    await wait(()=>expect(element('.cv-unread').textContent).toMatch(/Yeni işlemler/));expect(activeBuffer.viewportY).toBe(5);click('.cv-unread');expect(activeBuffer.viewportY).toBe(40);expect(element<HTMLElement>('.cv-unread').hidden).toBe(true);expect(opens).toBe(1);
    const consoleRoot=element('[data-agent-console]'),beforeFits=fits,handle=element('#task-panel-resizer');handle.dispatchEvent(new window.KeyboardEvent('keydown',{key:'ArrowLeft',bubbles:true,cancelable:true}) as unknown as Event);await wait(()=>expect(fits).toBeGreaterThan(beforeFits));expect(element('[data-agent-console]')).toBe(consoleRoot);expect(element('.cv-terminal-host .terminal-instance')).toBe(terminalInstance);expect(opens).toBe(1);
    const terminalEscape=new window.KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true});terminalInstance.dispatchEvent(terminalEscape as unknown as Event);expect(terminalEscape.defaultPrevented).toBe(false);expect(element<HTMLElement>('#task-panel').hidden).toBe(false);
    click('[data-detail-tab="console"]');expect(element<HTMLElement>('.cv-scroll').hidden).toBe(false);expect(element<HTMLElement>('.cv-native-terminal').hidden).toBe(true);expect(element('.cv-scroll').textContent).not.toContain('PTY_READY');expect(element('.cv-scroll').textContent).not.toContain('PTY_ACK_42');click('[data-detail-tab="terminal"]');await wait(()=>expect(element('.cv-terminal-host').textContent).toContain('PTY_ACK_42'));expect(element('.cv-terminal-host .terminal-instance')).toBe(terminalInstance);expect(opens).toBe(1);
    expect(window.document.querySelector('[data-action="complete-run"]')).toBeNull();server.service.complete(server.service.snapshot().runs[0]!.id,{success:true,summary:'done'});await wait(()=>expect(server.service.snapshot().runs[0]?.status).toBe('completed'));
    expect(server.service.snapshot().tasks[0]?.status).toBe('review');
  },20000);
  it('merges bounded activity deltas without duplicating messages or replacing a mounted console', async () => {
    await createProject();const project=server.service.snapshot().projects[0]!;
    const task=server.service.createTask({projectId:project.id,title:'Delta terminal fixture',provider:'command',terminalMode:'stream',command:{executable:process.execPath,args:['-e','console.log("initial output");setInterval(()=>{},1000)']}});
    const run=server.service.startTask(task.id);await wait(()=>expect(window.document.querySelector(`[data-open-task="${task.id}"]`)).not.toBeNull());click(`[data-open-task="${task.id}"]`);click('[data-detail-tab="console"]');
    await wait(()=>expect(element('.cv-timeline').textContent).toContain('initial output'));
    const instance=element('[data-agent-console]'),now=new Date().toISOString();
    const delta={events:[{id:'delta-event',runId:run.id,taskId:task.id,type:'stdout',message:'bounded new activity',createdAt:now}],messages:[{id:'delta-message',taskId:task.id,runId:run.id,agentId:null,authorType:'agent',authorName:'Fixture worker',text:'Incremental progress message',createdAt:now}],runs:[{id:run.id,status:'running',lastActivityAt:now,activeMs:72000}]};
    server.service.emit('update',delta);server.service.emit('update',delta);
    await wait(()=>expect(element('.card-activity').textContent).toContain('bounded new activity'));
    expect(element('[data-agent-console]')).toBe(instance);
    expect(element('.cv-timeline').textContent).toContain('initial output');
    expect(element('.task-card').textContent).toContain('1:12');
    click('[data-detail-tab="console"]');expect(element('.conversation-history').textContent).toContain('Incremental progress message');
    expect(window.document.querySelectorAll('.cv-node.cv-assistant')).toHaveLength(1);
    await server.service.stop(run.id);
  },20000);
  it('creates a history fork through the closed task action without starting an agent', async () => {
    await createProject(); const project = server.service.snapshot().projects[0]!;
    const source = server.service.createTask({ projectId: project.id, title: 'Closed conversation', description: 'Original request', status: 'done' });
    server.service.postMessage(source.id, { text: 'Saved context', authorType: 'agent' });
    await wait(() => expect(window.document.querySelector(`[data-open-task="${source.id}"]`)).not.toBeNull());
    click(`[data-open-task="${source.id}"]`); click('[data-action="fork-task"]');
    input('#modal textarea[name="text"]', 'Explore another approach'); submit('#modal form');
    await wait(() => expect(server.service.snapshot().tasks).toHaveLength(2));
    const fork = server.service.snapshot().tasks.find(task => task.id !== source.id)!;
    expect(fork.forkedFromTaskId).toBe(source.id); expect(fork.conversationContext).toContain('Saved context');
    expect(fork.status).toBe('backlog'); expect(server.service.snapshot().runs).toHaveLength(0);
    expect(server.service.task(source.id).status).toBe('done');
  });

  it('shows the conversation of a task resumed for merge recovery, which has no history source to read', async () => {
    await createProject(); const project = server.service.snapshot().projects[0]!;
    const task = server.service.createTask({ projectId: project.id, title: 'Merged after recovery', status: 'done' });
    const resume = { sourceId: '', provider: 'claude' as const, sessionId: 'fe83d9b9-5c3f-41c6-8877-e49efdf4566e', initialMessage: 'Finish the requested merge.' }, at = new Date().toISOString();
    server.service.store.state.runs.push({ id: 'run_merge_recovery', taskId: task.id, status: 'completed', provider: 'claude', startedAt: at, finishedAt: at, exitCode: 0, executionMode: 'native', pendingCommands: [], continuation: 0, historyResume: resume });
    Object.assign(server.service.task(task.id), { historyResume: resume, currentRunId: 'run_merge_recovery' });
    server.service.postMessage(task.id, { text: 'Merge conflicts are queued for agent resolution.', authorType: 'agent' });
    const lookups = vi.spyOn(server.service.history, 'list');
    await wait(() => expect(window.document.querySelector(`[data-open-task="${task.id}"]`)).not.toBeNull()); click(`[data-open-task="${task.id}"]`);
    await wait(() => expect(element('.task-panel').textContent).toContain('Merge conflicts are queued for agent resolution.'));
    // The transcript request is asynchronous; give a wrong one time to fail before asserting it never happened.
    await new Promise((resolve) => setTimeout(resolve, 1000));
    // The board prefetches the session list (limit 30); the task transcript must not request it as if it were one session.
    expect(element('.task-panel').textContent).not.toContain('not iterable'); expect(lookups.mock.calls.some(([, query]) => (query as Record<string, string>).limit === '100')).toBe(false);
  });

  it('offers a new session with history instead of resuming a failed session', async () => {
    await createProject(); const project = server.service.snapshot().projects[0]!;
    const source = server.service.createTask({ projectId: project.id, title: 'Failed resume', status: 'failed' });
    const at = new Date().toISOString();
    server.service.store.state.runs.push({ id: 'run_resume_fixture', taskId: source.id, status: 'failed', provider: 'codex', startedAt: at, finishedAt: at, exitCode: 1, executionMode: 'native', pendingCommands: [], continuation: 0, historyResume: { sourceId: 'hist_missing', provider: 'codex', sessionId: '11111111-1111-4111-8111-111111111111', initialMessage: 'Resume instruction' } });
    server.service.task(source.id).currentRunId = 'run_resume_fixture';
    server.service.postMessage(source.id, { text: 'Saved history', authorType: 'agent' });
    const send = vi.spyOn(server.service, 'sendTaskMessage').mockImplementation(async (id, input: any) => server.service.postMessage(id, { text: input.text, authorType: 'user' }));
    await wait(() => expect(window.document.querySelector(`[data-open-task="${source.id}"]`)).not.toBeNull()); click(`[data-open-task="${source.id}"]`); click('[data-detail-tab="console"]');
    await wait(() => expect(element('#task-message-form [type=submit]').textContent).toBe('Geçmişle yeni oturum')); expect(send).not.toHaveBeenCalled();
    input('#task-message-input', 'Keep this instruction'); submit('#task-message-form');
    await wait(() => expect(send).toHaveBeenCalledTimes(1));
    expect(send.mock.calls[0]?.[1]).toMatchObject({ text: 'Keep this instruction', continueSession: true, allowHistoryFallback: true });
  });

  it('requeues completed tasks and requires approval before starting a new session with saved history', async () => {
    await createProject(); const project = server.service.snapshot().projects[0]!;
    const source = server.service.createTask({ projectId: project.id, title: 'Reopen completed work', status: 'done', provider: 'codex' });
    const at = new Date().toISOString();
    server.service.store.state.runs.push({ id: 'run_requeue_fixture', taskId: source.id, status: 'completed', provider: 'codex', startedAt: at, finishedAt: at, exitCode: 0, executionMode: 'native', pendingCommands: [], continuation: 0 });
    server.service.task(source.id).currentRunId = 'run_requeue_fixture';
    server.service.postMessage(source.id, { text: 'Saved history', authorType: 'agent' });
    await wait(() => expect(window.document.querySelector(`[data-open-task="${source.id}"]`)).not.toBeNull());
    selectTask(source.id); input('#bulk-task-status', 'ready'); click('#move-selected-tasks');
    await wait(() => expect(server.service.task(source.id).status).toBe('ready'));
    // Live updates never pop a dialog; the open task shows the question as a notice in its console.
    await new Promise(resolve => setTimeout(resolve, 300)); expect(element('#modal').hasAttribute('open')).toBe(false);
    expect(server.service.snapshot().runs).toHaveLength(1);
    click(`[data-open-task="${source.id}"]`); click('[data-detail-tab="console"]');
    await wait(() => expect(element('.queued-history-notice').textContent).toContain('yeni bir oturum'));
    click('[data-queued-history-dismiss]'); await wait(() => expect(window.document.querySelector('.queued-history-notice')).toBeNull());
    await wait(() => expect(window.document.querySelector('[data-action="confirm-queued-history"]')).not.toBeNull());
    const start = vi.spyOn(server.service, 'startQueuedTask').mockImplementation(async (id, value: any) => {
      expect(id).toBe(source.id); expect(value.allowHistoryFallback).toBe(true);
      delete server.service.task(id).queuedContinuation;
      return server.service.run('run_requeue_fixture');
    });
    // The header button asks in the app's own dialog; declining starts nothing.
    click('[data-action="confirm-queued-history"]'); await wait(() => expect(element('#modal').textContent).toContain('yeni bir oturum'));
    click('#modal [data-action="close-modal"]'); await wait(() => expect(element('#modal').hasAttribute('open')).toBe(false)); expect(start).not.toHaveBeenCalled();
    click('[data-action="confirm-queued-history"]'); submit('#modal form');
    await wait(() => expect(start).toHaveBeenCalledTimes(1));
  });

  it('lists the general workspace first under the workspace label and manages recurring schedules there', async () => {
    await withLibrary();
    const workspace = server.service.snapshot().generalWorkspace!;
    expect(element('#project-list').firstElementChild?.id).toBe('workspace-nav');
    expect(element('#workspace-nav').textContent).toContain('Genel çalışma alanı');
    expect(element('.library-nav').textContent).not.toContain('Genel çalışma alanı');
    click('#workspace-nav');
    await wait(() => expect(element('#breadcrumb-project').textContent).toBe('Genel çalışma alanı'));
    expect(element('#workspace-nav').classList.contains('active')).toBe(true);
    expect(element('#project-tab-schedules').classList.contains('active')).toBe(true);
    expect(element('#project-tab-settings').hidden).toBe(true);
    expect(element('#board').textContent).toContain(workspace.repositoryPath);
    expect(element('#create-task').textContent).toContain('Yeni zamanlama');
    click('[data-action="new-schedule"]'); assertModalShell();
    // The essentials stay in view: name, instructions with compact agent pickers, repeat and time; the rest is under Advanced.
    for (const id of ['#field-agentId', '#field-provider', '#field-model-choice']) expect(element(`.schedule-composer-bar ${id}`)).toBeTruthy();
    expect(element('.schedule-when-row #field-scheduleKind')).toBeTruthy(); expect(element('.schedule-when-row #field-times')).toBeTruthy();
    expect(element<HTMLDetailsElement>('.schedule-advanced').open).toBe(false);
    for (const id of ['#field-timezone', '#field-startAt', '#field-overlap', '#field-catchUp', '#field-terminalMode', '#field-workflowId']) expect(element(`.schedule-advanced ${id}`)).toBeTruthy();
    expect(element('.modal-footer .schedule-enabled input[name="enabled"]')).toBeTruthy();
    expect(window.document.querySelector('#field-name')).toBeNull();
    input('#field-title', 'Haftalık rapor'); input('#field-description', 'Rapor yaz');
    edit('#field-scheduleKind', 'weekly');
    expect(element('[data-kind-panel="weekly"]').hidden).toBe(false); expect(element('[data-kind-panel="cron"]').hidden).toBe(true);
    for (const box of window.document.querySelectorAll<HTMLInputElement>('input[name="weekdays"]') as unknown as HTMLInputElement[]) box.checked = ['1', '3'].includes(box.value);
    edit('#field-times', '9:00, 18:30'); edit('#field-timezone', 'Europe/Istanbul');
    await wait(() => expect(element('#schedule-preview').querySelectorAll('li')).toHaveLength(3));
    expect(element('#schedule-preview .source-badge').textContent).toBe('Europe/Istanbul');
    edit('#field-provider', 'command'); input('#field-executable', process.execPath); input('#field-args', '["-e","1"]');
    submit('#modal form');
    await wait(() => expect(server.service.snapshot().schedules).toHaveLength(1));
    const schedule = server.service.snapshot().schedules[0]!;
    expect(schedule).toMatchObject({ projectId: workspace.id, name: 'Haftalık rapor', timezone: 'Europe/Istanbul', recurrence: { kind: 'daily', times: ['09:00', '18:30'], weekdays: [1, 3] }, task: { title: 'Haftalık rapor', description: 'Rapor yaz', provider: 'command', command: { executable: process.execPath, args: ['-e', '1'] } } });
    await wait(() => expect(element('.schedule-card').textContent).toContain('09:00, 18:30'));
    // Pausing from the card keeps the definition and drops the next run.
    (element(`[data-toggle-schedule="${schedule.id}"]`) as HTMLInputElement).checked = false; commit(`[data-toggle-schedule="${schedule.id}"]`);
    await wait(() => expect(server.service.snapshot().schedules[0]).toMatchObject({ enabled: false, nextRunAt: null }));
    await wait(() => expect(element('.schedule-card').classList.contains('is-disabled')).toBe(true));
    click(`[data-run-schedule="${schedule.id}"]`);
    await wait(() => expect(server.service.snapshot().tasks.filter((task) => task.scheduleId === schedule.id)).toHaveLength(1));
    // The workspace board lists its own tasks, marked with their schedule.
    click('#project-tab-board');
    await wait(() => expect(element('.card-schedule.recurring').textContent).toContain('Haftalık rapor'));
    click('#project-tab-schedules');
    await wait(() => expect(element(`[data-edit-schedule="${schedule.id}"]`)).toBeTruthy());
    click(`[data-edit-schedule="${schedule.id}"]`);
    expect(element<HTMLSelectElement>('#field-scheduleKind').value).toBe('weekly');
    edit('#field-scheduleKind', 'cron'); edit('#field-expression', '0 7 1 * *');
    submit('#modal form');
    await wait(() => expect(server.service.snapshot().schedules[0]!.recurrence).toEqual({ kind: 'cron', expression: '0 7 1 * *' }));
    // Renaming the schedule renames the task it creates.
    click(`[data-edit-schedule="${schedule.id}"]`); input('#field-title', 'Aylık rapor'); submit('#modal form');
    await wait(() => expect(server.service.snapshot().schedules[0]).toMatchObject({ name: 'Aylık rapor', task: { title: 'Aylık rapor' } }));
    const css = await uiStyleSource();
    expect(css).toContain('.schedules-board{display:block;width:100%;max-width:none}');
    click(`[data-edit-schedule="${schedule.id}"]`); click(`[data-delete-schedule="${schedule.id}"]`); submit('#modal form');
    await wait(() => expect(server.service.snapshot().schedules).toHaveLength(0));
    expect(server.service.snapshot().tasks).toHaveLength(1);
  });

  it('shows on the schedule card why its last task cannot start', async () => {
    await createProject(); const project = server.service.snapshot().projects[0]!;
    const schedule = server.service.schedules.create({ projectId: project.id, timezone: 'UTC', recurrence: { kind: 'interval', every: 1, unit: 'hours' }, task: { title: 'Saatlik not', provider: 'command', command: { executable: process.execPath, args: ['-e', '1'] } } });
    const dependency = server.service.createTask({ projectId: project.id, title: 'Bitmemiş bağımlılık', status: 'backlog' });
    const blocked = server.service.schedules.runNow(schedule.id);
    server.service.store.state.tasks.find((task) => task.id === blocked.id)!.dependsOn = [dependency.id];
    await wait(() => expect(server.service.task(blocked.id).queueReason).toBeTruthy());
    click('#project-tab-schedules');
    await wait(() => expect(element('.schedule-outcome.blocked').textContent).toContain(server.service.task(blocked.id).queueReason!));
    click(`.schedule-outcome.blocked [data-open-task="${blocked.id}"]`);
    await wait(() => expect(element('#task-panel').textContent).toContain('Saatlik not'));
  });

  it('schedules a project task for later and shows it in the schedules tab and details instead of on the board', async () => {
    await createProject(); const project = server.service.snapshot().projects[0]!;
    click('#create-task'); input('#field-title', 'Sonra başlat'); edit('#field-status', 'ready');
    const later = new Date(Date.now() + 3 * 3600_000); later.setSeconds(0, 0);
    const local = `${later.getFullYear()}-${String(later.getMonth() + 1).padStart(2, '0')}-${String(later.getDate()).padStart(2, '0')}T${String(later.getHours()).padStart(2, '0')}:${String(later.getMinutes()).padStart(2, '0')}`;
    edit('#field-scheduledAt', local);
    expect(element('#task-tab-triggers .task-option-count').textContent).toBe('1');
    submit('#modal form');
    await wait(() => expect(server.service.snapshot().tasks[0]).toMatchObject({ title: 'Sonra başlat', status: 'ready', scheduledAt: later.toISOString() }));
    const task = server.service.snapshot().tasks[0]!;
    // A task waiting for its start time stays off the board; the schedules tab lists it.
    expect(window.document.querySelector(`#board [data-open-task="${task.id}"]`)).toBeNull();
    expect(element('#task-count').textContent).toContain('0 görev');
    // It waits instead of starting.
    await new Promise((resolve) => setTimeout(resolve, 1200));
    expect(server.service.task(task.id)).toMatchObject({ status: 'ready', currentRunId: null });
    click('#project-tab-schedules');
    await wait(() => expect(element('.scheduled-task-row').textContent).toContain('Sonra başlat'));
    expect(element('.library-empty').textContent).toContain('Henüz zamanlama yok.');
    click(`.scheduled-task-row`);
    await wait(() => expect(element('[data-detail-tab="info"]')).toBeTruthy()); click('[data-detail-tab="info"]');
    await wait(() => expect(element<HTMLInputElement>('#info-scheduledAt').value).toBe(local));
    commit('#info-scheduledAt', '');
    await wait(() => expect(server.service.task(task.id).scheduledAt).toBeUndefined());
    click('#project-tab-board');
    await wait(() => expect(element(`#board [data-open-task="${task.id}"]`)).toBeTruthy());
    expect(project.id).toBe(task.projectId);
  });

  it('resizes the left sidebar by dragging and keyboard, enforces width limits, and persists across reloads', async () => {
    const css = await uiStyleSource();
    expect(css).toContain('--sidebar-width:232px');
    expect(css).toContain('.app-shell{display:grid;grid-template-columns:var(--sidebar-width) minmax(0,1fr)');
    expect(css).toContain('.app-shell.files-open{grid-template-columns:var(--sidebar-width) minmax(0,1fr) var(--files-panel-width)}');

    const setViewport = (width: number): void => {
      Object.defineProperty(window, 'innerWidth', { value: width, writable: true, configurable: true });
      window.dispatchEvent(new window.Event('resize'));
    };
    const rootStyle = (): string => window.document.documentElement.style.getPropertyValue('--sidebar-width');
    const pointer = (target: EventTarget, type: string, clientX: number): void => {
      const event = new window.Event(type, { bubbles: true, cancelable: true }) as unknown as PointerEvent;
      Object.defineProperties(event, { button: { value: 0 }, pointerId: { value: 1 }, clientX: { value: clientX } });
      target.dispatchEvent(event);
    };
    const pressKey = (key: string, shiftKey = false): void => {
      element('#sidebar-resizer').dispatchEvent(new window.KeyboardEvent('keydown', { key, shiftKey, bubbles: true, cancelable: true }) as unknown as Event);
    };

    setViewport(1600);
    const handle = element('#sidebar-resizer');
    expect(handle.getAttribute('role')).toBe('separator');
    expect(handle.getAttribute('aria-orientation')).toBe('vertical');
    expect(handle.getAttribute('aria-controls')).toBe('main-sidebar');
    expect(handle.getAttribute('tabindex')).toBe('0');
    expect(handle.hidden).toBe(false);
    expect(handle.getAttribute('aria-valuemin')).toBe('180');
    expect(handle.getAttribute('aria-valuemax')).toBe('480');
    expect(handle.getAttribute('aria-valuenow')).toBe('232');

    // Dragging widens and narrows the sidebar within the min/max bounds and saves on release.
    pointer(handle, 'pointerdown', 232);
    expect(window.document.documentElement.classList.contains('resizing-sidebar')).toBe(true);
    pointer(window.document, 'pointermove', 340);
    expect(rootStyle()).toBe('340px');
    expect(handle.getAttribute('aria-valuenow')).toBe('340');
    pointer(window.document, 'pointermove', 900);
    expect(rootStyle()).toBe('480px');
    pointer(window.document, 'pointermove', 40);
    expect(rootStyle()).toBe('180px');
    pointer(window.document, 'pointermove', 320);
    pointer(window.document, 'pointerup', 320);
    expect(window.document.documentElement.classList.contains('resizing-sidebar')).toBe(false);
    expect(window.localStorage.getItem('aiws.sidebar-width')).toBe('320');

    // A reload restores the saved width and clamps it dynamically on narrower viewports without losing the saved preference.
    await remountRenderer({ 'aiws.sidebar-width': '440' });
    setViewport(1600);
    expect(rootStyle()).toBe('440px');
    expect(element('#sidebar-resizer').getAttribute('aria-valuenow')).toBe('440');
    setViewport(900);
    expect(rootStyle()).toBe('360px');
    expect(window.localStorage.getItem('aiws.sidebar-width')).toBe('440');
    setViewport(1600);
    expect(rootStyle()).toBe('440px');

    // Mobile layout and collapsed state both hide the resize handle, and expanding keeps the saved width.
    setViewport(700);
    expect(element('#sidebar-resizer').hidden).toBe(true);
    setViewport(1600);
    expect(element('#sidebar-resizer').hidden).toBe(false);
    click('#sidebar-toggle');
    expect(element('.app-shell').classList.contains('sidebar-collapsed')).toBe(true);
    expect(element('#sidebar-resizer').hidden).toBe(true);
    click('#sidebar-toggle');
    expect(element('.app-shell').classList.contains('sidebar-collapsed')).toBe(false);
    expect(element('#sidebar-resizer').hidden).toBe(false);
    expect(rootStyle()).toBe('440px');

    // Keyboard shortcuts adjust the width and persist it; double-click resets to the default width.
    pressKey('Home');
    expect(rootStyle()).toBe('180px');
    expect(window.localStorage.getItem('aiws.sidebar-width')).toBe('180');
    pressKey('ArrowRight');
    expect(rootStyle()).toBe('196px');
    pressKey('ArrowRight', true);
    expect(rootStyle()).toBe('244px');
    pressKey('ArrowLeft');
    expect(rootStyle()).toBe('228px');
    pressKey('End');
    expect(rootStyle()).toBe('480px');
    expect(window.localStorage.getItem('aiws.sidebar-width')).toBe('480');

    element('#sidebar-resizer').dispatchEvent(new window.MouseEvent('dblclick', { bubbles: true, cancelable: true }) as unknown as Event);
    expect(rootStyle()).toBe('');
    expect(window.localStorage.getItem('aiws.sidebar-width')).toBeNull();
    expect(element('#sidebar-resizer').getAttribute('aria-valuenow')).toBe('232');
  });

});
