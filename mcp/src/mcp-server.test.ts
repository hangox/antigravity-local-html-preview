import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { afterAll, describe, expect, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  appendTokenToRelativeUrl,
  injectPreviewAnnotationBridge,
  injectPreviewLayoutGuard,
  injectPreviewTokenAndBridge,
} from './html-rewriter.ts';
import { isPathAllowed, isPathInsideRoot, scanHtmlFiles } from './scanner.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));
const MCP_ROOT = resolve(__dirname, '..');
const DIST_MCP_SERVER = join(MCP_ROOT, 'dist', 'mcp-server.mjs');
const DIST_UI_HTML = join(MCP_ROOT, 'dist', 'ui.html');

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of tempDirs) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // 忽略清理异常
    }
  }
});

describe('HTML 重写与桥接注入单元测试', () => {
  test('appendTokenToRelativeUrl 仅对相对路径追加 token', () => {
    expect(appendTokenToRelativeUrl('images/a.png', 'tok123')).toBe('images/a.png?token=tok123');
    expect(appendTokenToRelativeUrl('./style.css?v=1#top', 'tok123')).toBe('./style.css?v=1&token=tok123#top');
    expect(appendTokenToRelativeUrl('app.js?token=old', 'tok123')).toBe('app.js?token=old');
    expect(appendTokenToRelativeUrl('#section1', 'tok123')).toBe('#section1');
    expect(appendTokenToRelativeUrl('https://example.com/a.png', 'tok123')).toBe('https://example.com/a.png');
    expect(appendTokenToRelativeUrl('data:image/png;base64,AAA', 'tok123')).toBe('data:image/png;base64,AAA');
  });

  test('injectPreviewTokenAndBridge 与 injectPreviewAnnotationBridge 保留 SVG 锚点并注入跨源滚动与快捷键脚本', () => {
    const sample = `<!doctype html>
<html>
<head>
  <link rel="stylesheet" href="./s.css" />
  <style>.svg{filter:url(#glow2)} .bg{background:url(../bg.png)}</style>
</head>
<body>
  <svg><filter id="glow2"></filter></svg>
  <img src="images/a.png" />
  <script>const tpl = '<div data-lhp-annotate="1"></div>';</script>
</body>
</html>`;

    const out = injectPreviewAnnotationBridge(
      injectPreviewLayoutGuard(injectPreviewTokenAndBridge(sample, 'tok123'))
    );
    expect(out).toContain('href="./s.css?token=tok123"');
    expect(out).toContain('url(../bg.png?token=tok123)');
    expect(out).toContain('filter:url(#glow2)');
    expect(out).toContain('src="images/a.png?token=tok123"');
    expect(out).toContain(`const tpl = '<div data-lhp-annotate="1"></div>';`);
    expect(out).toContain('<script data-lhp-bridge="1">');
    expect(out).toContain('<script data-lhp-layout-guard="1">');
    expect(out).toContain('<script data-lhp-annotate="1">');
    expect(out).toContain('lhp:get-scroll');
    expect(out).toContain('lhp:scroll-state');
    expect(out).toContain('lhp:scroll-to');
    expect(out).toContain('lhp:shortcut');
    expect(injectPreviewAnnotationBridge(out).match(/<script data-lhp-annotate="1">/g)?.length).toBe(1);
  });

  test('目录扫描按设计稿优先级排序并跳过敏感路径和路径穿越', () => {
    const root = createTempDir('lhp-scan-');
    mkdirSync(join(root, 'output', 'design'), { recursive: true });
    mkdirSync(join(root, 'node_modules', 'pkg'), { recursive: true });
    writeFileSync(join(root, 'index.html'), '<title>Home</title>');
    writeFileSync(join(root, 'output', 'design', 'hero.html'), '<title>Hero 设计稿</title>');
    writeFileSync(join(root, 'node_modules', 'pkg', 'ignored.html'), '<title>Ignored</title>');

    const files = scanHtmlFiles([root]);
    expect(files.length).toBe(2);
    expect(files[0].name).toBe('hero.html');
    expect(files[0].title).toBe('Hero 设计稿');
    expect(files[0].priority).toBe(100);
    expect(files.some((f) => f.name === 'ignored.html')).toBe(false);

    expect(isPathAllowed(join(homedir(), '.ssh', 'id_rsa'))).toBe(false);
    expect(isPathAllowed(join(homedir(), '.gemini', 'oauth_creds.json'))).toBe(false);
    expect(isPathInsideRoot('/tmp/root/../../etc/passwd', '/tmp/root')).toBe(false);
    expect(isPathInsideRoot('/tmp/root/sub/a.html', '/tmp/root')).toBe(true);
  });
});

describe('dist/mcp-server.mjs 真实 stdio MCP 协议端到端测试', () => {
  test('stdout 严格只输出合法 JSON-RPC，无任何杂散日志', async () => {
    expect(existsSync(DIST_MCP_SERVER)).toBe(true);
    const dataDir = createTempDir('lhp-stdio-raw-');
    const proc = spawn('node', [DIST_MCP_SERVER, `--data-dir=${dataDir}`], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    try {
      const stdoutLines: string[] = [];
      let buffer = '';
      const firstResponse = await new Promise<Record<string, unknown>>((resolveRes, rejectRes) => {
        const timer = setTimeout(() => rejectRes(new Error('MCP initialize 超时')), 8000);
        proc.stdout.on('data', (chunk: Buffer) => {
          buffer += chunk.toString('utf-8');
          const lines = buffer.split('\n');
          buffer = lines.pop() ?? '';
          for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed) continue;
            stdoutLines.push(trimmed);
            try {
              const parsed = JSON.parse(trimmed) as Record<string, unknown>;
              if (parsed.id === 1) {
                clearTimeout(timer);
                resolveRes(parsed);
              }
            } catch (err) {
              clearTimeout(timer);
              rejectRes(new Error(`stdout 包含非 JSON 行: ${trimmed} (${err})`));
            }
          }
        });
        proc.once('exit', (code) => {
          clearTimeout(timer);
          rejectRes(new Error(`子进程提前退出 code=${code}`));
        });

        const initReq = JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-03-26',
            capabilities: {},
            clientInfo: { name: 'test-client', version: '1.0.0' },
          },
        });
        proc.stdin.write(`${initReq}\n`);
      });

      expect(firstResponse.id).toBe(1);
      expect(firstResponse.result).toBeDefined();
      expect(stdoutLines.length).toBeGreaterThanOrEqual(1);
      for (const line of stdoutLines) {
        const obj = JSON.parse(line) as { jsonrpc?: string };
        expect(obj.jsonrpc).toBe('2.0');
      }
    } finally {
      if (!proc.killed) {
        proc.kill('SIGTERM');
      }
    }
  });

  test('完整 MCP App 资源、工具元数据、静态站点预览与安全边界闭环', async () => {
    expect(existsSync(DIST_MCP_SERVER)).toBe(true);
    expect(existsSync(DIST_UI_HTML)).toBe(true);

    const siteRoot = createTempDir('lhp-e2e-site-');
    mkdirSync(join(siteRoot, 'output', 'design'), { recursive: true });
    mkdirSync(join(siteRoot, 'output', 'design', 'images'), { recursive: true });

    const targetHtml = join(siteRoot, 'output', 'design', 'demo.html');
    writeFileSync(
      targetHtml,
      `<!doctype html>
<html>
<head>
  <title>E2E 设计稿</title>
  <link rel="stylesheet" href="style.css" />
</head>
<body>
  <h1>核心标题</h1>
  <p>这是一段用于划词 Comment 与 Quote 的正文内容。</p>
  <img src="images/pixel.png" />
</body>
</html>`
    );
    writeFileSync(join(siteRoot, 'output', 'design', 'style.css'), 'body { font-family: sans-serif; }');
    writeFileSync(
      join(siteRoot, 'output', 'design', 'images', 'pixel.png'),
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
    );

    const dataDir = createTempDir('lhp-e2e-data-');
    const transport = new StdioClientTransport({
      command: 'node',
      args: [DIST_MCP_SERVER, `--data-dir=${dataDir}`],
      stderr: 'pipe',
    });

    const client = new Client(
      { name: 'lhp-e2e-client', version: '1.0.0' },
      { capabilities: {} }
    );

    await client.connect(transport);
    try {
      // 1. 验证服务端能力声明
      const serverCaps = client.getServerCapabilities();
      expect(serverCaps?.tools).toBeDefined();
      expect(serverCaps?.resources).toBeDefined();

      // 2. 验证 tools/list 元数据
      const toolsList = await client.listTools();
      const previewTool = toolsList.tools.find((t) => t.name === 'preview_html');
      expect(previewTool).toBeDefined();
      const previewMeta = previewTool?._meta as Record<string, unknown> | undefined;
      expect((previewMeta?.ui as { resourceUri?: string } | undefined)?.resourceUri).toBe(
        'ui://local-html-preview/app.html'
      );
      expect(
        (previewMeta?.['com.google.antigravity/ui'] as { entrypoints?: Array<{ type: string }> } | undefined)
          ?.entrypoints?.[0]?.type
      ).toBe('aux_pane');

      for (const appToolName of [
        'app_scan_html',
        'app_open_html',
        'app_get_source',
        'app_stat_html',
        'app_update_state',
        'app_open_external',
        'app_resolve_file_by_content',
        'app_stage_inline_html',
      ]) {
        const t = toolsList.tools.find((item) => item.name === appToolName);
        expect(t).toBeDefined();
        const meta = t?._meta as { ui?: { visibility?: string[] } } | undefined;
        expect(meta?.ui?.visibility).toEqual(['app']);
      }

      // 2.5 验证自定义文件查看器工具 view_html_file 元数据
      const fileViewerTool = toolsList.tools.find((t) => t.name === 'view_html_file');
      expect(fileViewerTool).toBeDefined();
      const fvMeta = fileViewerTool?._meta as Record<string, unknown> | undefined;
      expect((fvMeta?.ui as { resourceUri?: string } | undefined)?.resourceUri).toBe(
        'ui://local-html-preview/app.html'
      );
      const fvEntry = (
        fvMeta?.['com.google.antigravity/ui'] as {
          entrypoints?: Array<{ type: string; title?: string; extensions?: string[] }>;
        } | undefined
      )?.entrypoints?.[0];
      expect(fvEntry).toEqual({
        type: 'file',
        title: 'Local HTML Preview',
        extensions: ['.html', '.htm'],
      });

      // 3. 验证 resources/list 与 resources/read
      const resourcesList = await client.listResources();
      const uiRes = resourcesList.resources.find((r) => r.uri === 'ui://local-html-preview/app.html');
      expect(uiRes).toBeDefined();
      expect(uiRes?.mimeType).toBe('text/html;profile=mcp-app');

      const readRes = await client.readResource({ uri: 'ui://local-html-preview/app.html' });
      expect(readRes.contents.length).toBe(1);
      const uiContent = readRes.contents[0];
      expect(uiContent.mimeType).toBe('text/html;profile=mcp-app');
      expect('text' in uiContent && uiContent.text).toBeTruthy();
      const uiText = 'text' in uiContent ? uiContent.text : '';
      expect(Buffer.byteLength(uiText, 'utf-8')).toBeLessThan(10 * 1024 * 1024);
      expect(uiText).toContain('updateModelContext');
      expect(uiText).toContain('readServerResource');
      expect(uiText).toContain('app_resolve_file_by_content');
      expect(uiText).toContain('app_stage_inline_html');
      expect(uiText).toContain('source-editor-host');
      expect(uiText).toContain('source-search-btn');
      expect(uiText).toContain('source-wrap-checkbox');
      expect(uiText).toContain('source-copy-btn');
      expect(uiText).toContain('cm-lhp-annotated-line');
      expect(uiText).toContain('cm-lhp-comment-gutter');
      expect(uiText).toContain('Comment');
      expect(uiText).toContain('Quote');

      const uiContentMeta = (uiContent as { _meta?: { ui?: { csp?: { frameDomains?: string[]; connectDomains?: string[] } } } })
        ._meta?.ui;
      expect(uiContentMeta?.csp?.frameDomains?.[0]).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      expect(uiContentMeta?.csp?.connectDomains?.[0]).toBe(uiContentMeta?.csp?.frameDomains?.[0]);

      // 4. 空参数调用 preview_html({})
      const emptyCall = await client.callTool({ name: 'preview_html', arguments: {} });
      expect(emptyCall.isError).not.toBe(true);
      const emptySc = emptyCall.structuredContent as { previewOrigin: string; token: string; files: unknown[] };
      expect(emptySc.previewOrigin).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      expect(emptySc.token.length).toBeGreaterThanOrEqual(16);
      expect(Array.isArray(emptySc.files)).toBe(true);

      // 5. 指定文件路径调用 preview_html({ filePath }) 并通过内置 HTTP 服务验证 HTML + 静态资源
      const fileCall = await client.callTool({
        name: 'preview_html',
        arguments: { filePath: targetHtml, workspaceDir: siteRoot },
      });
      expect(fileCall.isError).not.toBe(true);
      const sc = fileCall.structuredContent as {
        previewOrigin: string;
        token: string;
        currentFile: { path: string; mountId: string; previewUrl: string };
        currentPreviewUrl: string;
        currentFingerprint: string;
      };
      expect(sc.currentFile.path).toBe(targetHtml);
      expect(sc.currentPreviewUrl).toMatch(/^\/site\/[a-f0-9]{12}\//);

      // 未带 token 访问预览页应被 401 拒绝
      const unauthSiteRes = await fetch(`${sc.previewOrigin}${sc.currentPreviewUrl}`);
      expect(unauthSiteRes.status).toBe(401);

      // 带 token 访问预览页返回 200 并包含三大注入脚本与跨源滚动/快捷键能力
      const authSiteRes = await fetch(`${sc.previewOrigin}${sc.currentPreviewUrl}?token=${sc.token}`);
      expect(authSiteRes.status).toBe(200);
      expect(authSiteRes.headers.get('content-type')).toContain('text/html');
      const siteHtml = await authSiteRes.text();
      expect(siteHtml).toContain('data-lhp-bridge="1"');
      expect(siteHtml).toContain('data-lhp-layout-guard="1"');
      expect(siteHtml).toContain('data-lhp-annotate="1"');
      expect(siteHtml).toContain('lhp:get-scroll');
      expect(siteHtml).toContain('lhp:shortcut');
      expect(siteHtml).toContain(`href="style.css?token=${sc.token}"`);
      expect(siteHtml).toContain(`src="images/pixel.png?token=${sc.token}"`);

      // 验证关联静态资源加载
      const cssRes = await fetch(`${sc.previewOrigin}/site/${sc.currentFile.mountId}/output/design/style.css?token=${sc.token}`);
      expect(cssRes.status).toBe(200);
      expect(cssRes.headers.get('content-type')).toContain('text/css');

      const pngRes = await fetch(`${sc.previewOrigin}/site/${sc.currentFile.mountId}/output/design/images/pixel.png?token=${sc.token}`);
      expect(pngRes.status).toBe(200);
      expect(pngRes.headers.get('content-type')).toContain('image/png');

      // 验证路径穿越拦截
      const traversalStatus = await new Promise<number>((resolveStatus, rejectStatus) => {
        const u = new URL(sc.previewOrigin);
        const req = httpRequest(
          {
            hostname: u.hostname,
            port: Number(u.port),
            path: `/site/${sc.currentFile.mountId}/../../etc/passwd?token=${sc.token}`,
            method: 'GET',
          },
          (res) => {
            res.resume();
            resolveStatus(res.statusCode ?? 0);
          }
        );
        req.on('error', rejectStatus);
        req.end();
      });
      expect([403, 404]).toContain(traversalStatus);

      // 6. 验证 app_get_source 与 app_stat_html 及敏感路径拦截
      const srcCall = await client.callTool({ name: 'app_get_source', arguments: { filePath: targetHtml } });
      expect(srcCall.isError).not.toBe(true);
      expect((srcCall.structuredContent as { content: string }).content).toContain('核心标题');

      const statCall = await client.callTool({ name: 'app_stat_html', arguments: { filePath: targetHtml } });
      expect(statCall.isError).not.toBe(true);
      expect((statCall.structuredContent as { exists: boolean; fingerprint: string }).exists).toBe(true);

      const forbiddenCall = await client.callTool({
        name: 'app_get_source',
        arguments: { filePath: join(homedir(), '.ssh', 'id_rsa') },
      });
      expect(forbiddenCall.isError).toBe(true);

      // 7. 验证 v2.1.0 file_viewer 工具与内容解析 / 内联暂存链路
      const fvCall = await client.callTool({
        name: 'view_html_file',
        arguments: { file: { name: 'demo.html', resourceUri: 'antigravity-file://uuid/demo.html' } },
      });
      expect(fvCall.isError).not.toBe(true);
      const fvSc = fvCall.structuredContent as {
        mode: string;
        previewOrigin: string;
        token: string;
        fileViewer: { name: string; resourceUri: string };
      };
      expect(fvSc.mode).toBe('file_viewer');
      expect(fvSc.fileViewer).toEqual({
        name: 'demo.html',
        resourceUri: 'antigravity-file://uuid/demo.html',
      });

      // 先让工作区目录被记住，再按 SHA-256 + 字节长度精准匹配工作区文件
      await client.callTool({
        name: 'app_scan_html',
        arguments: { customPath: siteRoot, rememberCustom: true },
      });
      const rawBytes = readFileSync(targetHtml);
      const realSha = createHash('sha256').update(rawBytes).digest('hex');

      const matchedCall = await client.callTool({
        name: 'app_resolve_file_by_content',
        arguments: { fileName: 'demo.html', sha256: realSha, byteLength: rawBytes.byteLength },
      });
      expect(matchedCall.isError).not.toBe(true);
      const matchedSc = matchedCall.structuredContent as {
        matched: boolean;
        file?: { path: string };
        previewUrl?: string;
      };
      expect(matchedSc.matched).toBe(true);
      expect(matchedSc.file?.path).toBe(targetHtml);
      expect(matchedSc.previewUrl).toMatch(/^\/site\/[a-f0-9]{12}\//);

      const unmatchedCall = await client.callTool({
        name: 'app_resolve_file_by_content',
        arguments: {
          fileName: 'demo.html',
          sha256: '0'.repeat(64),
          byteLength: rawBytes.byteLength,
        },
      });
      expect((unmatchedCall.structuredContent as { matched: boolean }).matched).toBe(false);

      const inlineHtmlSample = '<!doctype html><html><head><title>Inline</title></head><body><p>单文件内联内容</p></body></html>';
      const stageCall = await client.callTool({
        name: 'app_stage_inline_html',
        arguments: { html: inlineHtmlSample, fileName: 'inline.html' },
      });
      expect(stageCall.isError).not.toBe(true);
      const stageSc = stageCall.structuredContent as {
        previewOrigin: string;
        token: string;
        previewUrl: string;
      };
      expect(stageSc.previewUrl).toMatch(/^\/inline\/[a-f0-9]{16}$/);

      const unauthInlineRes = await fetch(`${stageSc.previewOrigin}${stageSc.previewUrl}`);
      expect(unauthInlineRes.status).toBe(401);

      const authInlineRes = await fetch(`${stageSc.previewOrigin}${stageSc.previewUrl}?token=${stageSc.token}`);
      expect(authInlineRes.status).toBe(200);
      expect(authInlineRes.headers.get('content-type')).toContain('text/html');
      const authInlineBody = await authInlineRes.text();
      expect(authInlineBody).toContain('单文件内联内容');
      expect(authInlineBody).toContain('data-lhp-layout-guard="1"');
      expect(authInlineBody).toContain('data-lhp-annotate="1"');
    } finally {
      await client.close();
    }
  });
});
