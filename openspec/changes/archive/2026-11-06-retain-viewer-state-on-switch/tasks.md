# Tasks

## 1. 保留查看器上下文

- [x] 1.1 在 `src/host/editorProvider.ts` 启用隐藏时保留 Webview 上下文，保留现有会话启动与销毁路径；运行 `npm run typecheck` 和 `npm run compile`，并在真实 VS Code 中确认切换标签页返回后搜索、树展开/折叠和横纵滚动位置均保持。
- [x] 1.2 在 `test/session.test.ts` 使用现有 fake client 覆盖加载后重复 `ready`，断言仅回传已有状态且数据库请求次数不增加；运行 `npm run test:unit -- test/session.test.ts` 验证通过。
- [x] 1.3 在 `README.md` 的功能说明中记录切换保留浏览状态、手动刷新读取新数据、关闭重开正常初始化的边界；核对文档与本变更规格一致。

## 2. 宿主集成与用户行为验收

- [x] 2.1 扩展 `test/electron/suite/index.cjs` 的宿主场景：打开其他编辑器标签页后返回，验证选中对象、当前页、排序、过滤和列布局保持，隐藏期间空闲时外部写入成功，手动刷新可读到新内容，关闭重开正常初始化；运行 `npm run test:electron` 验证通过。
- [x] 2.2 在真实 VS Code 中单独验收切换操作系统窗口、重复切换标签页以及读取过程中切走后返回，确认无切换引发的加载、无浏览状态丢失且进行中的操作可正常完成；在任务记录中写明观察结果，不能以宿主快照代替前端检查。
- [x] 2.3 运行 `npm run verify`，确认类型、构建、单元/协议与锁集成检查通过；检查最终改动不引入可见性触发的数据库读取或长期连接。

## 验证记录（2026-11-06）

- `npm run test:unit -- test/session.test.ts`：14/14 通过。重复三次 `ready` 后完整状态一致，fake client 请求日志没有新增记录。
- `npm run verify`：类型检查、构建、138 个单元/协议测试、4 个锁集成测试全部通过。最终改动没有新增可见性/焦点处理、数据库连接或查询路径；现有启动与销毁流程保持。
- `npm run test:electron`：真实 VS Code 扩展宿主通过。测试在 orders 第二页设置排序、过滤和列布局，切到文本编辑器后外部写入，再返回比较完整会话状态；验证手动刷新采用外部更新、关闭后会话注销、重开初始化及列布局恢复。宿主状态比较不视为前端 DOM 验收。
- 运行环境：先清除继承的 `ELECTRON_RUN_AS_NODE`；受限环境的 AppContainer ACL 阻止 VS Code 启动，改为在限制外使用缓存的 VS Code 执行后通过。本机安装版另有更新互斥，未修改其权限或更新设置。
- 自动 UI 验收曾受阻：computer-use 首次可列出应用，随后 `list_windows` 连续返回 `Computer Use helper already has an active request`，重置 JavaScript 会话后仍失败；这部分不计为自动前端验收通过。
- **用户手工前端验收通过**：用户在真实 VS Code 中测试后确认“都通过了”，覆盖搜索、树展开/折叠、横纵滚动、重复标签页切换、操作系统窗口切换，以及读取中切走后返回正常完成且无切换引发的加载或状态丢失；刷新和关闭重开正常，持久化列布局恢复。本项依据用户实际前端观察，不以宿主快照替代。
- 外部写入联调：在用户指定的 `.tmp/fixtures/fixture.duckdb` 的 `users` 表，通过独立 Node 进程成功插入 `id = 3, name = external-refresh-test`，随后关闭连接与实例；用户确认切回仍保留原内容、手动刷新后看到新记录。测试标记记录保留在 fixture 中。
