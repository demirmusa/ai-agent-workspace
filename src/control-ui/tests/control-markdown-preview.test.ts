import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { afterEach, describe, expect, it, vi } from 'vitest';

interface View { show(path: string, text: string): void }

describe('Markdown view of the file editor', () => {
  let dom: JSDOM;
  afterEach(() => dom.window.close());
  function open(path: string, text: string, read: (path: string) => Promise<object> = async () => ({})) {
    dom = new JSDOM('<!doctype html><section id="view"></section>', { runScripts: 'outside-only', url: 'http://localhost/' });
    const window = dom.window as any, opened: string[] = [];
    window.CSS ??= { escape: (value: string) => value };
    for (const file of ['../../node_modules/marked/marked.min.js', '../../node_modules/dompurify/dist/purify.min.js', '../i18n.js', '../ui-common.js']) window.eval(readFileSync(new URL(file, import.meta.url), 'utf8'));
    window.AIWSFiles = {};
    window.eval(readFileSync(new URL('../files/markdown-preview.js', import.meta.url), 'utf8'));
    const element = window.document.querySelector('#view') as HTMLElement;
    const view = window.AIWSFiles.markdownView(element, { read, open: (target: string) => opened.push(target) }) as View;
    view.show(path, text);
    const one = (selector: string) => element.querySelector(selector) as HTMLElement;
    const link = (label: string) => [...element.querySelectorAll('a')].find((item) => item.textContent === label)!;
    return { window, element, view, opened, one, link, drawn: () => vi.waitFor(() => expect(element.querySelector('article')?.childNodes.length).toBeGreaterThan(0)) };
  }

  it('renders GitHub-flavoured Markdown in the shared look', async () => {
    const { element, one, drawn } = open('guide.md', '---\nname: guide\n---\n# Guide\none\nline\n\n- [x] done\n- [ ] open\n\n| a | b |\n|---|--:|\n| 1 | 2 |\n\n```js\nlet a = 1\n```\n');
    await drawn();
    expect(one('.cv-code[data-language=yaml]').textContent).toBe('name: guide');
    expect(one('.cv-code[data-language=js]').textContent).toBe('let a = 1\n');
    expect(one('.cv-h1').textContent).toBe('Guide'); expect(one('.cv-h1 + p').innerHTML).toBe('one\nline');
    expect([...element.querySelectorAll('.cv-task')].map((item) => item.getAttribute('data-checked'))).toEqual(['true', 'false']);
    expect(one('.cv-table td:last-child').style.textAlign).toBe('right');
  });

  it('keeps the HTML of a file from reaching anything the app acts on', async () => {
    const { window, element, drawn } = open('a.md', '<div id="board" class="modal" data-editor-close="a.md" style="position:fixed" onclick="bad()">html</div>\n<script>window.bad = 1</script><form><input name="x"><button data-action="pay">Pay</button></form>\n\n<img src="x.png" onerror="bad()">\n\n[run](javascript:bad())');
    await drawn();
    expect([...element.querySelectorAll('div')].find((item) => item.textContent === 'html')!.getAttributeNames()).toEqual([]);
    expect(element.querySelector('script,form,input,button,[onerror],[data-action]')).toBeNull();
    expect([...element.querySelectorAll('a')].map((item) => item.getAttribute('href'))).not.toContain('javascript:bad()');
    expect(window.bad).toBeUndefined();
  });

  it('opens project links in the editor, jumps to headings and leaves the project to nothing else', async () => {
    const { window, opened, link, one, drawn } = open('docs/guide.md', '# Tablo örneği!\n\n[next](next.md#part) [up](../READ%20ME.md) [root](/src/a.ts) [out](../../secret.md) [site](https://example.com/) [top](#tablo-örneği)');
    await drawn();
    for (const label of ['next', 'up', 'root', 'out']) link(label).click();
    expect(opened).toEqual(['docs/next.md', 'READ ME.md', 'src/a.ts']);
    expect(link('out').hasAttribute('href')).toBe(false);
    expect(link('site').target).toBe('_blank'); expect(link('site').rel).toBe('noopener noreferrer');
    const jumped = vi.fn(); window.Element.prototype.scrollIntoView = function () { jumped(this); };
    link('top').click(); expect(jumped).toHaveBeenCalledWith(one('.cv-h1'));
  });

  it('reads pictures of the project through the files API', async () => {
    const read = vi.fn(async (path: string) => path.endsWith('.svg') ? { content: '<svg/>' } : { image: 'data:image/png;base64,AA==' });
    const { element, drawn } = open('docs/guide.md', '![a](logo.png) ![b](../b.svg)', read);
    await drawn();
    await vi.waitFor(() => expect([...element.querySelectorAll('img')].map((image) => image.getAttribute('src'))).toEqual(['data:image/png;base64,AA==', 'data:image/svg+xml;charset=utf-8,%3Csvg%2F%3E']));
    expect(read.mock.calls.map(([path]) => path)).toEqual(['docs/logo.png', 'b.svg']);
  });

  it('shows pictures and videos of https sites, and links the ones it cannot show', async () => {
    const asset = 'https://github.com/user-attachments/assets/0192f416-2aa2', film = 'https://example.com/film.mp4';
    const { window, element, view, opened, link, drawn } = open('docs/guide.md', `![badge](https://example.com/b.svg) ![plain](http://example.com/c.png) [![inner](//example.com/d.png)](https://example.com/)\n\n${asset}\n\nsee ${film} here\n\n<video autoplay><source src="${film}"></video>\n\n<video src="demo.mp4"></video>\n\n<video src="gone.mp4"></video>\n\n<video src="http://example.com/old.mp4"></video>`,
      async (path) => path.endsWith('demo.mp4') ? { url: '/api/demo' } : {});
    await drawn();
    const sources = (selector: string) => [...element.querySelectorAll(selector)].map((item) => item.getAttribute('src'));
    expect(sources('img')).toEqual(['https://example.com/b.svg', 'https://example.com/d.png']); expect(link('plain').getAttribute('href')).toBe('http://example.com/c.png');
    await vi.waitFor(() => expect(sources('video')).toEqual([asset, film, '/api/demo'])); expect(element.querySelector('source,[autoplay]')).toBeNull(); expect(link(film).target).toBe('_blank');
    link('docs/gone.mp4').click(); expect(opened).toEqual(['docs/gone.mp4']); expect(link('Video').getAttribute('href')).toBe('http://example.com/old.mp4');
    // An edit keeps the players; what fails to load becomes a link, or its name alone inside another link.
    const [player] = element.querySelectorAll('video'); view.show('docs/guide.md', `${asset}\n\nedited ![badge](https://example.com/b.svg) [![inner](https://example.com/d.png)](https://example.com/)`);
    await vi.waitFor(() => expect(element.textContent).toContain('edited')); expect(element.querySelector('video')).toBe(player);
    for (const media of element.querySelectorAll('img,video')) media.dispatchEvent(new window.Event('error'));
    expect(element.querySelector('img,video')).toBeNull(); expect(link(asset).getAttribute('href')).toBe(asset); expect(link('badge').getAttribute('href')).toBe('https://example.com/b.svg');
    expect(element.querySelector('a[href="https://example.com/"]')!.innerHTML).toBe('<span>inner</span>');
  });

  it('follows edits and keeps the reading position of each file', async () => {
    const { window, element, view, one, drawn } = open('a.md', '# A');
    await drawn();
    element.scrollTop = 40; element.dispatchEvent(new window.Event('scroll'));
    view.show('a.md', '# A2'); await vi.waitFor(() => expect(one('.cv-h1').textContent).toBe('A2')); expect(element.scrollTop).toBe(40);
    view.show('b.md', '# B'); await vi.waitFor(() => expect(one('.cv-h1').textContent).toBe('B')); expect(element.scrollTop).toBe(0);
    view.show('a.md', '# A2'); await vi.waitFor(() => expect(one('.cv-h1').textContent).toBe('A2')); expect(element.scrollTop).toBe(40);
  });
});
