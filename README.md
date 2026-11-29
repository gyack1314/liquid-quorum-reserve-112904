# 试验箱液位的独立测点核定与保守供液

源引用 chain 指同一原始测点；valid 为半开时段。水量与阈值为合成整数。act 表示实体阀已动作，flow 是实际确认的量。普通备用预留未释放前不可让另一笔使用。 flow 的最后一项为实际增量回执的身份，相同数量但不同 ID 可以是两份流量。

资料目录 inputs 包含 tank.json。资料入口只检查文件和 JSON 外层格式。

## 本地运行

使用 Node.js 22 和 npm 安装锁定环境、检查资料并运行测试。

```sh
npm ci --ignore-scripts --no-audit --no-fund
node inspect-inputs.mjs
npm test
```

可向检查入口传入另一个资料目录。输出包含相对文件名及字节数，错误会附上文件名。
