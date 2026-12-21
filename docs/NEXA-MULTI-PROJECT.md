# Nexa 多專案主機操作指南

本版供受保護的候選主機驗收。MCP 預設沒有安裝專案主機，明確帶專案作用域的執行或查詢會收到 `PROJECT_ROUTE_DISABLED`。請求中的設定、權杖或聊天內容無法啟用主機。舊版 `writer_workbench` 保留原有入口與儲存位置。

候選啟動接線使用 `installNexaProjectHostForStartup(host)`，僅由經審核的受保護本機啟動器在 MCP 子程序載入 `mcp-server.mjs` 前呼叫。每個程序只接受一次由 `createNexaProjectHost` 建立的主機，伺服器取得後即關閉安裝入口。未安裝時仍回到預設拒絕；此介面不核發授權、不讀取呼叫端提供的設定路徑，也不代表 HTTP 正式啟動器已啟用或獲准切換。

HTTP 候選接線沿用既有 stdio 子程序及 IPC。在受保護且已審核的 Windows 開發者發布目錄，獨立啟動器須先以 `installNexaProjectChildSpawnerForHttp({expectedSha256})` 安裝固定發布檔 `server/src/nexa-project-host-startup.mjs` 的核准摘要，再載入 HTTP 伺服器。該檔須由受保護發布流程提供真實主機組合及授權依賴；本工程不自動建立或啟用它。每次子程序啟動或重啟均重新驗證該檔案，沿用原 stdin、stdout、stderr、IPC 與 OAuth 驗證。未安裝保持原本啟動路徑；已安裝但摘要或身分不符即拒絕啟動，不降級。摘要檢查不能取代發布根、模組相依閉包、ACL 與可信啟動器的獨立驗收。

## 註冊兩個彼此獨立的專案

操作員先在受保護環境建立互不重疊的絕對目錄。註冊表、狀態、工作樹、政策目錄和每個 Git 倉庫各用一個實體根。使用專屬服務帳號與 ACL。目錄替換或權限來源不明時停止操作。下例的變數由主機維護設定提供，工具呼叫端只提供已登錄識別碼。

```js
import { createNexaProjectRegistry } from "./server/src/nexa-project-registry.mjs"
import { createNexaProjectHost } from "./server/src/nexa-project-host.mjs"
import { createProjectOwnershipSnapshotReader, createProjectWorkspaceAllocationPublisher }
  from "./server/src/mcp-development-workstream-tools.mjs"

const catalog = {
  alpha: { root: alphaRoot, branch: "main", remote: alphaOrigin, profile: "node" },
  bravo: { root: bravoRoot, branch: "main", remote: bravoOrigin, profile: "python-unittest" }
}
const roots = {stateRoot, worktreeRoot, policyRoot}
const registry = createNexaProjectRegistry({
  storageRoot, catalog, authorize, gitExecutable, initialProjectStores: roots
})
const ownership = registry.createWorkspaceOwnershipLookup({
  ...createProjectOwnershipSnapshotReader({stateRoot, worktreeRoot}),
  ...createProjectWorkspaceAllocationPublisher({stateRoot, worktreeRoot, gitRunner}),
  authorizeAllocation
})
const host = createNexaProjectHost({registry, ...roots, gitRunner, authorize})
```

- `authorize` 須按實際主體、專案、動作、請求階段與有效期限檢查授權。註冊表的 `register`、`activate` 和 `provision` 分別核准。工作區配置另經 `authorizeAllocation`。以既有可信身分服務實作，禁止使用測試的固定核准回呼。
- `gitExecutable` 和 `gitRunner` 來自受審核的主機工具鏈。執行器限定工作目錄及命令，回傳完整退出碼、訊號、逾時與截斷狀態。不可接受使用者命令列。倉庫需有相符的 GitHub HTTPS origin、分支與獨立 Git 身分。
- 僅對全新註冊表呼叫一次 `registry.initialize({principal})`。新表版本從 0 起算。新專案呼叫 `registry.registerAndActivate({principal,catalog_key,expected_revision})`，同一次發布完成註冊與啟用。兩個動作各占一版，下一次操作使用回執的 `registry_revision`。版本衝突時重新查證。
- 主機在註冊表發布前以獨佔建立方式準備空白工作流、Journal、工作樹及政策目錄。既有目錄不會自動接管。建立過程中斷時保留部分資料與綁定倉庫根目錄的註冊鎖供查核。不可刪除鎖後重試。
- 主機配置新的 `dev_workspace_` 加 24 位小寫十六進位識別碼和唯一的 `dev_workstream_YYYYMMDD-HHmmss_` 加 12 位小寫十六進位識別碼。以啟用回執的 `project_id`、`repository_id`、`revision` 及上述兩個識別碼組成 `scope`，把 `revision` 命名為 `project_revision`。執行 `ownership.allocateWorkspace({principal,...scope})`，將其回傳的 `revision` 作為 `workspace_revision`。這六欄就是執行所需的 `context`。增加工作樹時配置新的工作流與工作區，保留專案與倉庫身分。

## 核准、執行及撤銷

獨立維護端以專案政策根下的專案識別碼目錄建立 `createPiStandingPolicyPublisher`。傳入 `host.resolveProjectWorkspace` 和明確拒絕舊版查詢的 `resolveWorkspace`。維護端擁有寫入權限，服務執行帳號只讀。版本 3 的核准範例使用已驗證的 OAuth 主體。

```js
const {project_id, repository_id, project_revision, ...workspace} = context
const plan = {
  schema_version: 3, principal, project_id, repository_id, project_revision,
  scopes: [workspace], capabilities: ["filesystem.read", "git.status"],
  expires_at_ms: approvedExpiry
}
const preview = await publisher.preview(plan)
```

操作員核對預覽的主體、作用域、能力、期限和摘要。只有核准後，維護端才呼叫 `publisher.issue(plan, reviewedDigest)`。期限使用絕對毫秒時間，建議短期且最長 30 天。明確的 `null` 代表有效至撤銷，須另行審核。每筆最多 64 個工作區。以 `publisher.list()` 查核、`publisher.revoke(policy_id)` 撤銷。識別碼留在管理端。重疊、損壞、過期或撤銷的政策不得觸發寬鬆替代路徑。

下例供隔離主機測試，`authentication` 由可信傳輸提供。使用同一意圖識別碼查詢或接續原操作，修改內容時使用新的意圖。不得由呼叫者提交認證物件或常設授權證明。

```js
const intent = {
  request_kind: "autonomous_engineering", context,
  intent_id: "review-project-01", goal: "Read the project guide and inspect Git",
  requested_actions: [
    {step_id: "guide", capability: "filesystem.read", input: {path: "README.md"}},
    {step_id: "status", capability: "git.status", input: {}, depends_on: ["guide"]}
  ]
}
const record = await host.execute(intent, authentication)
const current = await host.inspect({context, operation_id: record.state.operation_id}, authentication)
```

成功須核對 `state.status`、步驟收據、`journal_receipt`、操作識別碼與投影雜湊。結果不明時先查原操作並隔離，禁止以新識別碼重送可能已生效的操作。啟用經獨立核准的 MCP 主機後，執行工具使用 `dev_pi_execute_intent` 的 `intent_json`，查詢工具使用 `dev_pi_execution_status` 的 `context` 和 `operation_id`。

- 讀取檔案上限 8192 位元組，列目錄上限 50 筆。Git 狀態使用固定 porcelain v1 NUL 格式，拒絕不完整的觀察。
- 需要寫入時另核准 `filesystem.write` 或 `filesystem.patch`。套用補丁前核對檔案 SHA-256。工作樹、來源版本或權限改變時停止。
- `workspace.create_checkpoint` 另需配置 `authorizeCheckpointCreate`。主機須先透過 `createProjectCheckpointProvisioner` 在有效專案交易租約內核准並配置儲存。讀取及狀態檢查不能補建遺失資料。未證明跨程序排他、原持有者停止、獨立決策儲存及 Windows 持久性前，保持實際恢復停用。
- 專案版常設授權尚未開放任意 Shell、Git 提交、整合、推送及部署。測試設定名稱本身沒有執行權限。

## 受控測試派送

僅適用於含有固定驗證來源的專案。可信目錄的 `profile` 必須是 `mcp_multi_project_core` 或 `mcp_multi_project_git`。普通 `node` 與 `python-unittest` 示範專案不會自動取得這兩種能力。主機要先核准固定執行器、安裝位置和工具鏈清單，並在受保護的發布目錄使用實際的 `releaseRoot`。若缺少受審核 Git 清單，正式主機保持驗證停用。不得將測試注入參數接到傳輸層。

```js
import { createProjectFixedVerifier } from "./server/src/nexa-project-host.mjs"
const verification = createProjectFixedVerifier({releaseRoot})
const verifiedHost = createNexaProjectHost({
  registry, ...roots, gitRunner, authorize, authorizeVerificationClose, verification
})
```

- 用維護端預覽並核准 `verification.focused`。執行要求只可使用 `{step_id:"check", capability:"verification.focused", input:{suite:"mcp_multi_project_core"}}` 這類動作，套件須與登錄值相同。路徑、命令列、工具鏈和時限由固定執行器選定。
- 使用專屬、可供 AppContainer 存取的 Windows 暫存磁碟。核心及 Git 路線均由原生助手建立隨機、權限受限的短路徑目錄。禁止為了處理路徑錯誤而開放磁碟根目錄、修改既有祖先權限或停用檔案掃描。核心不取得 Git 執行權。
- 來源清單及準備完成後再次檢查授權，保留專案交易鎖至清理、快照比對和實體回執發布。準備期間撤銷不得啟動。父操作已登錄且尚無子操作時，主機在同一筆交易及請求內收回唯一啟動權、等待清理，並由獨立授權決定能否寫入未派送失敗紀錄。此時不建立子操作。已建立子操作但尚未啟動時，記錄 `launch_prevented`，不聲稱已終止程序。交易鎖失效不得發布成功回執。執行中若失去授權，獨立的 `authorizeVerificationClose` 只能確認當前已清理的工作，核對主體、作用域、步驟、請求雜湊、父子操作及階段。每次都須依主機政策核准。只能記錄原操作失敗，無權啟動程序、另建操作或補登成功。缺少這項授權或無法確證清理時，隔離並由受權人員對帳。
- 以 `original_result` 的來源清單、工作區快照、驗證清單、子操作及事件雜湊核對結果。截斷、逾時、非零退出、來源或工作區變動都不能通過。冷啟動須讀取同一個 Journal。已知失敗保留失敗證據，未知效果禁止自動重送。

## 驗證、候選發布與回退

1. 在獨立測試目錄以鎖定版本、已核對的原始碼清單與專屬暫存區執行。固定入口為 `mcp_multi_project_core` 和 `mcp_multi_project_git`。正式驗收需有 AppContainer、核准 Git 清單、無網路與工作清理證據。
2. 受控本機測試可用 `node --test --test-isolation=none tests/mcp/nexa-project-host.test.mjs`。使用已核對的 Node、Git 和 Python 3，僅執行內建一次性專案。涵蓋雙專案、同專案兩個工作樹、撤銷、冷啟動、程序取消與異常退出、Git 衝突。這項測試不證明已在 Pi 隔離執行 Python。
3. 記錄實際啟動器、發布目錄與版本、開發 HEAD、候選 SHA、工具鏈、資料來源和 ACL。逐一盤點舊版資料、存檔、Journal 鏈與隔離清單、交易、Checkpoint、工作樹、授權與排程。保留各項的受保護備份，於隔離副本驗證可還原及摘要相符。預設保留舊版資料位置，禁止用新專案初始化流程重建舊版資料。
4. 依 [Pi 發布預檢](PI-RELEASE-PREFLIGHT.md) 及 [R16 驗收](NEXA-R16-LIFECYCLE-ACCEPTANCE.md) 驗證確切候選。預檢與回退演練、進行中操作的停止和對帳、獨立核准與受控切換須逐項留下回執。任何一項缺失時維持原版。
5. 獲准切換後核對執行版、Pi 路由、Journal 鏈與隔離項目、交易、Checkpoint、授權和舊版唯讀功能。失敗時停止新增寫入，保留新舊資料及操作證據。先確認資料相容和未知效果，再由核准維護者將啟動器切回原發布目錄並複核相同項目。不得覆寫切換後的新資料或重播不明操作。
