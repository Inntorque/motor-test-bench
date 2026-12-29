# 仓库与发布管理

沿用 `Inntorque/motor-test-bench`，同时维护 Windows x64 与 Ubuntu x64，不拆成两套业务源码。远端默认分支为 main。当前本地工作分支 motor-test-bench；发布时应核对分支、提交和标签。

## 文件归属

| 位置 | 保存内容 | 不保存内容 |
| --- | --- | --- |
| Git 源码仓库 | desktop、browser、web、profiles、tests、scripts、docs、锁文件、CI | EXE、ZIP、node_modules、运行日志、真实测功数据、签名私钥 |
| docs/releases/ | 每版变更说明与验收结论 | 大型构建产物或重复旧操作手册 |
| GitHub Releases | 两个平台的 portable ZIP、更新 ZIP、在线升级工具 ZIP、签名清单 | 开发依赖、生产记录、私钥 |
| 本地 artifacts/releases/vX.Y.Z/ | 待审核发布附件 | 不纳入 Git |
| 本地 .runtime/ | 验证日志、截图、上传审核清单、临时工具链 | 不纳入 Git |

“更新 ZIP”包含完整的新版本程序，不是二进制差分；它不包含启动器、用户 config 和测功数据。根启动器/信任公钥升级另行部署完整便携包，不能通过普通应用更新默默替换。

## 版本和签名

应用使用 x.y.z；根 package.json、desktop/package.json 和对应锁文件同时更新，变更说明为 docs/releases/x.y.z.md。更新清单保留启动器 v1 的兼容字段，FOC CAN v4 设备协议见 [对接说明](specialized-motor-integration.md)。应用更新不会刷写驱动固件。

发布脚本使用 Ed25519 签名原始 manifest payload，并写入程序 ZIP 的 SHA-256、字节数、平台、架构、最低启动器版、协议主版和数据格式版。仓库只跟踪 desktop/release-public-key.pem。当前开发机私钥保存在仓库之外 `~/.local/share/inntorque-release/ed25519-private.pem`，权限 0600；应另行保管离线备份，不写进仓库、工件或日志。丢失私钥将不能向现有客户端发布可信更新。

首次部署已固定公钥，不能再次运行 release-key 脚本覆盖；脚本也会拒绝覆盖现有密钥。需要新密钥时应明确执行换钥部署。清单签名不替代 Windows Authenticode，当前尚无商业代码签名证书。

## 推送与发布的许可边界

1. 本地实现、检查、构建，运行 `npm run review:upload` 生成路径、大小、SHA-256 和删除清单。脚本不暂存、不提交、不上传；发现产物、记录或私钥会失败。
2. 经授权推送已审核分支，确认 Ubuntu 与 Windows 验证通过，再推送同一提交的 vX.Y.Z 标签。标签仍执行双平台验证。
3. 默认在持有原密钥的受信主机上分别构建两端，见 [本地构建命令](../README.md#双端版本与发布)。运行 `node scripts/verify_release.mjs` 校验便携包、版本包、旧版在线升级工具及两类签名清单后，向对应标签的 GitHub Release 草稿上传本次附件。
4. 如需由 CI 自动签名，在受保护的 release 环境配置 INNTORQUE_RELEASE_PRIVATE_KEY 并设置仓库变量 INNTORQUE_CI_SIGNING=true。标签验证通过后才自动创建草稿。手动运行 Prepare approved release draft 需输入 CREATE_DRAFT 并配置同一环境密钥。普通验证使用临时测试密钥。
5. 正式发布前下载草稿全部附件，在已审核的标签上运行 `node scripts/verify_release.mjs <附件目录>` 复核签名、大小和 SHA-256。确认版本与目标提交后将草稿发布为最新稳定版，或在已启用的 Publish verified desktop release 工作流中输入 PUBLISH 执行相同验证和发布。
6. 测试电脑启动/定时/手动检查正式 Releases。更新需点击确认，输出关闭且记录保存后切换。开发端推送不是强制终止现场测试的命令。

若已有同版本标签/Release，工作流不覆盖附件；更正正式版本必须升版本号。禁止使用无签名附件绕过客户端校验。两端验证任意一项失败，草稿任务不能执行。

## 可复现命令与外部依赖

Node 22.23.4、Go 1.27.4、Electron 45.3.3，npm 锁文件固定依赖。本地 `scripts/release.mjs` 可在 Ubuntu 构建 Windows 包，但交叉构建不能替代 Windows 运行测试。独立验证工作流覆盖 Ubuntu 24.04、Windows Server 2022 runner，使用一次性测试密钥构建便携包并验证启动、升级和回退（不使用生产密钥，不上传测试附件）；现场 Windows 电脑仍需适配器驱动和真实设备验收。

GitHub Actions 使用官方 [checkout](https://github.com/actions/checkout)、[setup-node](https://github.com/actions/setup-node)、[setup-go](https://github.com/actions/setup-go)；正式发布使用 GitHub CLI 创建草稿。源码审查清单不等于 Git 历史的敏感信息审计，不删除或改写历史。
