#!/usr/bin/env node
// 命令行入口：
//   node src/cli.mjs run [场景文件] [--json]        回放合成场景并输出值班报告（默认 inputs/tank.json）
//   node src/cli.mjs inspect [资料目录]               检查资料目录（复用仓库自带检查器）
//   node src/cli.mjs serve [--port 8123] [--scenario inputs/tank.json]  启动值班控制台
//   node src/cli.mjs help

import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { runScenarioFile, DEFAULT_SCENARIO } from './runner.mjs';
import { renderTextReport } from './report.mjs';
import { startServeCli } from './server.mjs';
import { inspectInputs } from '../inspect-inputs.mjs';

const REPO_ROOT = new URL('..', import.meta.url);
const DEFAULT_INPUT_DIR = new URL('../inputs/', import.meta.url);

function parseFlags(argv) {
  const flags = { json: false, port: 8123, scenario: null, positional: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--json') flags.json = true;
    else if (arg === '--port') flags.port = Number(argv[++i]);
    else if (arg === '--scenario') flags.scenario = argv[++i];
    else if (arg === '--help' || arg === '-h') flags.help = true;
    else flags.positional.push(arg);
  }
  return flags;
}

function usage() {
  return [
    '合成水箱边缘供液工具（Node.js 零依赖）',
    '',
    '用法：',
    '  node src/cli.mjs run [场景.json] [--json]   载入测点/需求，回放模拟泵反馈并输出值班报告',
    '  node src/cli.mjs inspect [资料目录]          检查资料目录中的 JSON 资料',
    '  node src/cli.mjs serve [--port 8123] [--scenario 场景.json]  启动中文值班控制台',
    '  node src/cli.mjs help                        显示本帮助',
    '',
    `默认场景：${DEFAULT_SCENARIO.pathname}（仓库内 inputs/tank.json）`,
  ].join('\n');
}

async function cmdRun(argv) {
  const flags = parseFlags(argv);
  if (flags.help) {
    console.log(usage());
    return 0;
  }
  const scenarioPath = resolve(flags.positional[0] ?? flags.scenario ?? DEFAULT_SCENARIO.pathname);
  const { report } = await runScenarioFile(scenarioPath, { path: scenarioPath });
  if (flags.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(renderTextReport(report));
  }
  return report.checksPassed ? 0 : 2; // 场景不变量核对失败用退出码 2（资料/运行错误为 1）
}

async function cmdInspect(argv) {
  const flags = parseFlags(argv);
  const dir = flags.positional[0] ?? DEFAULT_INPUT_DIR.pathname;
  const files = await inspectInputs(resolve(dir));
  console.log(JSON.stringify({ files }, null, 2));
  return 0;
}

async function cmdServe(argv) {
  const flags = parseFlags(argv);
  if (flags.help) {
    console.log(usage());
    return 0;
  }
  const scenarioPath = resolve(flags.scenario ?? flags.positional[0] ?? DEFAULT_SCENARIO.pathname);
  const { app, port, report } = await startServeCli({ scenarioPath, port: flags.port });
  console.log(`值班控制台已启动：http://127.0.0.1:${port}/`);
  console.log(`场景：${scenarioPath}；核对 ${report.checks.filter((c) => c.ok).length}/${report.checks.length} 通过`);
  const shutdown = async () => {
    await app.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  // 保持进程存活；服务由 node:http 句柄维持。
  return 0;
}

const invokedPath = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : null;
if (invokedPath === import.meta.url) {
  const [command, ...rest] = process.argv.slice(2);
  try {
    let code = 0;
    if (command === 'run' || command === undefined) code = await cmdRun(rest);
    else if (command === 'inspect') code = await cmdInspect(rest);
    else if (command === 'serve') code = await cmdServe(rest);
    else if (command === 'help' || command === '--help' || command === '-h') {
      console.log(usage());
    } else {
      console.error(`未知命令：${command}\n\n${usage()}`);
      code = 1;
    }
    // serve 命令不退出（HTTP 服务器保持事件循环）；其余命令显式退出。
    if (command !== 'serve') process.exitCode = code;
  } catch (error) {
    console.error(`错误：${error.message}`);
    if (error.code) console.error(`（${error.code}）`);
    process.exitCode = 1;
  }
}

export { cmdRun, cmdInspect, cmdServe, usage };
