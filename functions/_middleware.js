// Cloudflare Pages Functions 中间件：拦掉不该公开的仓库文件。
//
// 为什么不用 .assetsignore：那个文件只有 `wrangler pages deploy` 和 Workers
// 静态资源模式认，Pages 的 Git 集成构建（本仓库用的就是这种）完全不读它。
// 实测 v0.2.1 部署后 /package.json、/logo.png、/tests/core.test.js 仍全部 200。
//
// Pages Functions 中间件是 Git 集成构建下唯一能干预请求的入口，所以在这里
// 做一层精确匹配的拦截。只拦下面列出的路径，不碰任何页面实际引用的资源。

const BLOCKED = new Set([
  '/package.json',
  '/package-lock.json',
  '/README.md',
  '/ALGORITHM.md',
  '/LICENSE',
  '/.gitignore',
  '/.assetsignore',
  '/logo.png',
  '/logo_bg.png',
  '/favicon-32.png',
]);

const BLOCKED_PREFIXES = [
  '/tests/',
  '/scripts/',
  '/.github/',
  '/.git/',
  '/node_modules/',
  '/docs/',
  '/functions/',
];

export async function onRequest(context) {
  const path = new URL(context.request.url).pathname;

  if (BLOCKED.has(path) || BLOCKED_PREFIXES.some((p) => path.startsWith(p))) {
    return new Response('Not Found', {
      status: 404,
      headers: { 'Content-Type': 'text/plain; charset=utf-8' },
    });
  }

  return context.next();
}
