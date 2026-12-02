// 零依赖 HTTP 值班控制台：提供仪表盘页面与 JSON API。
//   GET  /                中文仪表盘
//   GET  /api/state       值班快照（snapshot）
//   GET  /api/report      完整回放报告
//   POST /api/replay      重新载入场景并回放
//   GET  /healthz         健康检查

import { createServer } from 'node:http';
import { replayScenario, runScenarioFile } from './runner.mjs';
import { dashboardHtml } from './dashboard.mjs';

export function createDashboardServer({ scenarioPath, initialReport = null } = {}) {
  let report = initialReport;
  let path = scenarioPath;

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const sendJson = (code, obj) => {
      const body = JSON.stringify(obj, null, 2);
      res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(body);
    };
    try {
      if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(dashboardHtml());
        return;
      }
      if (req.method === 'GET' && url.pathname === '/healthz') {
        sendJson(200, { ok: true, service: 'liquid-quorum-edge' });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/state') {
        if (!report) report = await runScenarioFile(path);
        sendJson(200, report.snapshot);
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/report') {
        if (!report) report = await runScenarioFile(path);
        sendJson(200, report);
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/replay') {
        const result = await runScenarioFile(path);
        report = result.report;
        sendJson(200, { ok: true, checksPassed: report.checksPassed, checks: report.checks.length });
        return;
      }
      sendJson(404, { error: 'not-found', path: url.pathname });
    } catch (error) {
      sendJson(500, { error: error.message, code: error.code ?? null });
    }
  });

  return {
    server,
    async start(port = 8123, host = '127.0.0.1') {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, resolve);
      });
      const address = server.address();
      return typeof address === 'object' && address ? address.port : port;
    },
    async close() {
      await new Promise((resolve) => server.close(resolve));
    },
    getReport() {
      return report;
    },
  };
}

export async function startServeCli({ scenarioPath, port = 8123, host = '127.0.0.1' }) {
  const initial = await runScenarioFile(scenarioPath);
  const app = createDashboardServer({ scenarioPath, initialReport: initial.report });
  const actualPort = await app.start(port, host);
  return { app, port: actualPort, report: initial.report };
}

// 便于测试：直接用场景对象构建已回放的服务。
export function createReplayedServer(scenario) {
  const { report } = replayScenario(scenario);
  return createDashboardServer({ initialReport: report });
}
