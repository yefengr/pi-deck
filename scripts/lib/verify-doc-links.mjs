import { execFileSync } from 'node:child_process';
import { posix as path } from 'node:path';
import { isMarkdownDocument } from './verify-changes.mjs';

// Verify plan 在安装依赖前运行。只读 Git 对象，不让未跟踪文件、大小写或本机符号链接影响结果。
function git(...args) {
  const bytes = execFileSync('git', ['--no-replace-objects', ...args], { maxBuffer: 16 * 1024 * 1024 });
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}

function parseDocument(text) {
  const anchors = new Set();
  const links = [];
  const counts = new Map();
  let fence;
  for (const [index, line] of text.split(/\r?\n/).entries()) {
    const marker = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (marker?.[1].startsWith(fence) && !marker[2].trim()) fence = undefined;
      continue;
    }
    if (marker) {
      fence = marker[1];
      continue;
    }
    // 按仓库的 ATX 标题生成锚点，保留中文和行内代码文字；重名时追加序号。
    const heading = /^ {0,3}#{1,6}\s+(.+)$/.exec(line);
    if (heading) {
      const title = heading[1].replace(/\s+#+\s*$/, '').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1');
      const base = title.trim().toLowerCase().replace(/[^\p{L}\p{N}\p{M} _-]/gu, '').replaceAll(' ', '-');
      let suffix = counts.get(base) ?? 0;
      let id = base;
      while (anchors.has(id)) id = `${base}-${++suffix}`;
      counts.set(base, suffix);
      anchors.add(id);
    }
    // 行内链接、图片及引用式定义；跳过代码示例，允许尖括号路径、一级括号和可选标题。
    const prose = line.replace(/(`+)(.+?)\1/g, '');
    const destination = /\]\(\s*(?:<([^>]+)>|((?:[^\s()<>]|\([^()\s]*\))+))(?:\s+["'][^"']*["'])?\s*\)/g;
    for (const match of prose.matchAll(destination)) {
      links.push({ line: index + 1, href: match[1] ?? match[2] });
    }
    const definition = /^ {0,3}\[[^\]]+\]:\s*(?:<([^>]+)>|(\S+))/.exec(prose);
    if (definition) links.push({ line: index + 1, href: definition[1] ?? definition[2] });
  }
  return { anchors, links };
}

function resolveLink(source, href) {
  const hash = href.indexOf('#');
  const pathname = (hash < 0 ? href : href.slice(0, hash)).split('?')[0];
  const fragment = hash < 0 ? '' : decodeURIComponent(href.slice(hash + 1));
  const relative = decodeURIComponent(pathname);
  const file = relative ? path.join(path.dirname(source), relative).replace(/\/$/, '') : source;
  return { file, fragment };
}

const files = new Set(['.']);
const documents = new Map();
for (const entry of git('ls-tree', '-r', '-t', '-z', '--full-tree', 'HEAD').split('\0')) {
  if (!entry) continue;
  const tab = entry.indexOf('\t');
  const [mode, , oid] = entry.slice(0, tab).split(' ');
  const file = entry.slice(tab + 1);
  files.add(file);
  if (mode === '100644' && isMarkdownDocument(file)) {
    documents.set(file, parseDocument(git('cat-file', 'blob', oid)));
  }
}

let checked = 0;
let errors = 0;
for (const [source, { links }] of documents) {
  for (const { line, href } of links) {
    // 外部 URL 和站点绝对路由不由仓库文件树验证，检查过程不发网络请求。
    if (/^(?:[a-z][a-z0-9+.-]*:|\/)/i.test(href)) continue;
    checked++;
    let problem;
    try {
      const { file, fragment } = resolveLink(source, href);
      if (!files.has(file)) problem = '目标不存在';
      else if (fragment && documents.has(file) && !documents.get(file).anchors.has(fragment)) problem = '标题不存在';
    } catch (error) {
      if (!(error instanceof URIError)) throw error;
      problem = 'URL 编码无效';
    }
    if (problem) {
      errors++;
      if (errors <= 30) console.error(`Markdown ${JSON.stringify(source)}:${line} ${problem}：${JSON.stringify(href)}`);
    }
  }
}
console.log(`Markdown：${documents.size} 份文档，${checked} 个仓库相对链接，${errors} 个错误。`);
if (errors) process.exitCode = 1;
