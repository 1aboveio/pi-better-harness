## 性能评审

设计或评审会重复执行的代码时，按仓库的性能设计原则评估工作量，并在评审结论中给出调用路径或测试依据。[ADR 0032 · 插件与共享运行时的性能设计原则](docs/adr/0032-runtime-performance-design.md)

## Windows 验收

Windows 发布候选包在腾讯云临时 VM 上验收，复用仓库的 [winvm 工具](docs/winvm.md#accept-a-windows-release-candidate)。普通用户验收和排障可复用同一台实例，单次最长 8 小时。创建时核实腾讯云到期自动销毁任务，期间持续验证修复并及时取回日志。到期后核实实例、系统盘、临时公网地址和临时对象已释放。日常 PR 的 Windows CI 保留快速回归检查。

## 首页维护

日常功能更新写在对应包的文档里，需要索引时更新 `llms.txt`。仅在维护者明确要求改首页，或首页演示、安装说明等内容已失实时，修改根目录的 `README.md`。改动遵循[首页维护约定](CONTRIBUTING.md#editing-the-project-homepage)。
