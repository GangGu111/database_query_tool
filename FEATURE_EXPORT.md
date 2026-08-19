# FEATURE_EXPORT —— 查询结果导出与 AI 导出询问功能设计

## 1. 背景与目标

`db_query` 工具允许用户连接数据库、执行 SQL 查询。但一个高频的后续诉求是：
> "这个结果挺好，能不能导出来发给同事/放进 Excel？"

本次新增功能围绕这个诉求展开，目标是：

1. **让结果可带走**：支持将任意查询结果一键导出为 `CSV` 或 `JSON` 文件。
2. **让 AI 主动关心用户**：当执行完一次查询后，前端以"助理"的口吻提示"是否需要把结果导出成 CSV / JSON"，实现"自然语言询问 → 一键导出"的轻量 AI 交互。
3. **不让用户等两次**：已经拿到的查询结果直接复用，不重复执行 SQL（"快速路径"）。
4. **后端兼容未来扩展**：为新增 `Excel / Parquet / PDF` 等格式预留扩展点。

---

## 2. 总体设计思路

### 2.1 分层架构

```
┌─────────────────────────────────────────────────────────────┐
│  Frontend (React + TypeScript + Ant Design)                 │
│  ┌───────────────────┐   ┌───────────────────────────────┐  │
│  │  ResultTable.tsx  │   │  execute.tsx (AI 询问交互)    │  │
│  │  · 导出下拉按钮    │   │  · 查询成功后展示 Alert 提示  │  │
│  │  · CSV / JSON 选项│   │  · 一键触发导出              │  │
│  └─────────┬─────────┘   └─────────────┬─────────────────┘  │
│            │                            │                    │
│            ▼                            ▼                    │
│  ┌───────────────────────────────────────────────────────┐  │
│  │  services/exportApi.ts                                │  │
│  │  · downloadQueryExport()                              │  │
│  │  · detectExportIntent()（可选调用）                   │  │
│  └────────────────────────┬──────────────────────────────┘  │
│                           │  axios (blob response)           │
└───────────────────────────┼──────────────────────────────────┘
                            │ HTTP
┌───────────────────────────┼──────────────────────────────────┐
│  Backend (FastAPI + SQLModel)                                 │
│                           ▼                                   │
│  ┌───────────────────────────────────────────────────────┐  │
│  │  api/v1/queries.py  · POST /{name}/query/export       │  │
│  │                      · POST /query/export-intent      │  │
│  └────────────────────────┬──────────────────────────────┘  │
│                           │                                   │
│  ┌───────────────────────────────────────────────────────┐  │
│  │  services/export_service.py                           │  │
│  │  · ExportFormat 枚举                                  │  │
│  │  · export_query_result(columns, rows, fmt)            │  │
│  │  · suggest_filename(sql, fmt)                         │  │
│  │  · detect_export_intent(message)                      │  │
│  │  · _to_csv / _to_json                                 │  │
│  └───────────────────────────────────────────────────────┘  │
└─────────────────────────────────────────────────────────────┘
```

### 2.2 核心设计原则

1. **单一职责**：`export_service` 只做"数据 → 文件字节"的转换；API 层只做鉴权/参数校验/响应封装；前端只做交互。
2. **快速路径优先**：如果前端已经持有 `rows + columns`，则直接复用，不重新跑 SQL，避免对数据库造成压力。
3. **格式可扩展**：通过 `ExportFormat` 枚举 + `if fmt == ...` 的分派点，未来新增格式只需在 `export_service.py` 中补充 `_to_xlsx` 等函数即可，不用动 API。
4. **类型先于实现**：前端所有 `ExportFormat`、`ExportIntentResponse` 类型集中定义在 `types/query.ts`；后端在 `schemas.py` 中集中声明 `ExportRequest / ExportIntentResponse`，保证前后端契约一致。
5. **AI 交互轻量化**：`detect_export_intent` 采用"关键词正则"而非调用 LLM——因为意图判断本身简单，避免为每次询问额外消耗 token；真正的 LLM 留给更复杂的 NL2SQL 场景。

---

## 3. 后端设计

### 3.1 新增文件与职责

**`backend/app/services/export_service.py`**

| 符号 | 职责 |
| --- | --- |
| `ExportFormat(Enum)` | 支持的格式：`csv` / `json` |
| `sanitize_filename(name)` | 清洗文件名，去除非法字符 |
| `export_query_result(columns, rows, fmt)` | 主入口，返回 `(bytes, media_type, ext)` |
| `suggest_filename(sql, fmt)` | 从 SQL 解析表名 + 时间戳生成文件名 |
| `detect_export_intent(message)` | 轻量关键词分类器，检测"导出 / download / csv / json" |
| `_stringify(value)` | 统一序列化：`datetime → ISO`、`bytes → hex`、`list/dict → JSON 字符串` |
| `_to_csv(...)` | CSV 序列化，写入 **UTF-8 BOM** 以兼容 Excel 中文乱码 |
| `_to_json(...)` | JSON 序列化，包含 `columns / rows / rowCount / exportedAt` |

**`backend/app/models/schemas.py`**

新增两个 Schema：

```python
class ExportRequest(BaseModel):
    sql: str
    format: ExportFormat
    filename: str | None = None
    rows: list[dict[str, Any]] | None = None      # 快速路径
    columns: list[QueryColumnInput] | None = None  # 快速路径

class ExportIntentResponse(BaseModel):
    is_export: bool
    format: str | None = None
    message: str | None = None
```

### 3.2 API 端点

**① `POST /api/v1/dbs/{name}/query/export`**

- **功能**：执行导出，直接返回文件字节流（`Content-Type: text/csv` 或 `application/json`）。
- **两种调用方式**：
  - **快速路径**：请求体带 `rows + columns` → 直接序列化，不重新执行 SQL。
  - **重跑路径**：请求体只带 `sql` → 后端调用 `execute_query_with_service` 获取最新数据后再导出。
- **响应头**：
  - `Content-Disposition: attachment; filename="xxx.csv"; filename*=UTF-8''xxx.csv`（同时提供 ASCII 与 RFC 5987 编码，保证浏览器正确解析中文文件名）
  - `X-Export-Row-Count: N`（方便前端/调试获取行数）
- **错误处理**：404（数据库不存在）、400（SQL 非法）、500（执行/序列化失败），错误体与现有端点一致 (`{"detail": "..."}`)。

**② `POST /api/v1/dbs/query/export-intent`**

- **功能**：轻量自然语言意图检测，不访问数据库。
- **用途**：供 AI 助理在查询完成后主动询问"要不要导出"；也可作为未来接入真正 LLM 意图识别的前置兜底。
- **响应示例**：
  ```json
  {"is_export": true, "format": "csv", "message": "已为您生成 CSV 格式的导出文件。"}
  ```

### 3.3 关键设计决策

1. **为什么 `detect_export_intent` 不用 LLM？**
   - 导出意图关键词非常明确（"导出/下载/csv/json"），正则即可覆盖 95%+ 场景。
   - 免去每次询问 1 次 LLM 调用，节省成本与延迟。
   - 未来如需语义理解升级，只需替换 `detect_export_intent` 的实现即可（接口契约不变）。

2. **为什么 CSV 加 BOM？**
   - Excel 默认用 ANSI 打开 CSV，没有 BOM 时中文字符会乱码。
   - BOM (`\ufeff`) 是行业标准做法。

3. **为什么后端返回原始 bytes 而不是 base64？**
   - 文件下载是浏览器原生场景，axios 配置 `responseType: "blob"` 后可直接触发 `Content-Disposition` 下载，用户体验最佳。
   - 避免 base64 膨胀 33% 的体积。

4. **为什么同时支持"快速路径"和"重跑路径"？**
   - 查询结果可能非常大（几千行），再跑一次会增加 DB 压力。
   - 但如果结果已过期，重跑路径给用户一次"重新导出最新数据"的机会。

---

## 4. 前端设计

### 4.1 新增/修改的文件

| 文件 | 变更 |
| --- | --- |
| `src/types/query.ts` | 新增 `ExportFormat` 联合类型、`ExportIntentResponse` 类型 |
| `src/services/exportApi.ts` | **新建**，封装 `downloadQueryExport`、`detectExportIntent` |
| `src/components/ResultTable.tsx` | 新增 `导出结果` 下拉按钮，支持 CSV/JSON |
| `src/pages/queries/execute.tsx` | 查询成功后显示 **AI 导出询问 Alert**，一键触发导出 |

### 4.2 `services/exportApi.ts` 封装要点

- 使用 `axios.post(..., { responseType: "blob" })` 接收二进制流。
- 解析 `Content-Disposition` 头的 `filename` / `filename*`，使用 `URL.createObjectURL` + 动态 `<a download>` 触发下载。
- 下载完成后 `revokeObjectURL`，避免内存泄漏。

### 4.3 `ResultTable.tsx` 交互

- 右上角新增 `导出结果` 按钮（`DownloadOutlined` 图标），作为下拉触发器。
- 下拉菜单提供两项：`导出为 CSV` / `导出为 JSON`。
- 利用 **已有 result.rows + result.columns** 走"快速路径"，零延迟导出。
- 导出期间按钮显示 `loading` 状态并禁用，防止重复点击。
- 缺少 `databaseName` 时按钮整体禁用，避免无效请求。

### 4.4 `execute.tsx` AI 询问交互

在 `handleExecute` 查询成功后，将 `showExportPrompt` 置为 `true`，展示如下 Alert：

> 📊 已查询到 **N 行** 数据。需要将结果导出为 **CSV** 或 **JSON** 文件吗？
>
> `[导出 CSV]` `[导出 JSON]` `[不用了]`

- 点击格式按钮 → 调用 `handleExportFromPrompt(format)` → 走 `downloadQueryExport`。
- 点击"不用了"或关闭 Alert → 仅清除提示，不影响后续操作。
- 导出失败时通过 `message.error` 统一提示。

### 4.5 类型安全

所有新接口均通过 `query.ts` 中的类型定义保证前后端一致：

```ts
export type ExportFormat = "csv" | "json";

export interface ExportIntentResponse {
  is_export: boolean;
  format?: ExportFormat | null;
  message?: string | null;
}
```

---

## 5. 数据流全景（时序图）

### 5.1 主动导出（用户点击按钮）

```
User            ResultTable          exportApi             Backend
 │   点击"导出 CSV"  │                    │                    │
 │────────────────►│ handleExport("csv") │                    │
 │                 │───────────────────►│                    │
 │                 │                    │ POST /export       │
 │                 │                    │ (rows + columns)   │
 │                 │                    │──────────────────►│
 │                 │                    │                    │ export_query_result
 │                 │                    │                    │ → CSV bytes
 │                 │                    │◄───────────────────│
 │                 │◄───────────────────│ Blob + filename    │
 │                 │  createObjectURL   │                    │
 │                 │  <a download>      │                    │
 │                 │  trigger click     │                    │
 │◄────────────────│ 浏览器下载文件     │                    │
```

### 5.2 AI 询问流程

```
User            execute.tsx            exportApi             Backend
 │  执行 SQL 查询    │                    │                    │
 │────────────────►│  POST /query       │                    │
 │                 │◄───────────────────│  QueryResult       │
 │                 │ showExportPrompt   │                    │
 │◄────────────────│ 显示 AI 询问 Alert │                    │
 │   点击"导出 CSV"  │                    │                    │
 │────────────────►│ handleExportFrom   │                    │
 │                 │   Prompt("csv")    │                    │
 │                 │───────────────────►│ POST /export       │
 │                 │                    │ (fast path)        │
 │                 │                    │──────────────────►│
 │                 │                    │◄───────────────────│
 │                 │◄───────────────────│ Blob               │
 │◄────────────────│ 下载完成 + message  │                    │
```

---

## 6. 扩展性规划

| 方向 | 扩展方式 |
| --- | --- |
| 新增格式（xlsx/parquet/pdf） | `ExportFormat` 加枚举值；`export_service.py` 加 `_to_xlsx` 等函数；前端 `exportMenu.items` 加一项 |
| 大数据量流式导出 | 后端 `export_query_result_endpoint` 改用 `StreamingResponse` 分块写出，避免一次性构造大 bytes |
| 导出鉴权/配额 | 在 endpoint 加 `Depends(get_current_user)` 和配额校验 |
| 基于角色的导出审批 | 为 `ExportRequest` 增加 `requireApproval` 字段，对接审批流 |
| 真正的 LLM 意图识别 | 替换 `detect_export_intent` 内部实现为 LLM 调用，接口契约保持不变 |

---

## 7. 兼容性与约束

- **无数据库迁移**：功能完全基于现有 `DatabaseConnection` 表，无需 Alembic 迁移。
- **无新增依赖**：CSV 用标准库 `csv`，JSON 用 `json`，前端用现有 axios/antd。
- **Python 版本**：依赖 `__future__.annotations` 与 `str | None` 语法，要求 **Python ≥ 3.10**（项目 `requires-python = ">=3.12"` 已满足）。
- **浏览器支持**：使用 `URL.createObjectURL` / `<a download>` / `Content-Disposition: filename*`，兼容所有主流浏览器。

---

## 8. 验收清单

- [x] 后端 `export_service.py` 通过 `python -m py_compile` 语法检查
- [x] 后端 `schemas.py` 新增 `ExportRequest / ExportIntentResponse` Schema
- [x] 后端 `queries.py` 新增两个路由：`/query/export`、`/query/export-intent`
- [x] 前端 `types/query.ts` 新增 `ExportFormat / ExportIntentResponse` 类型
- [x] 前端 `services/exportApi.ts` 封装下载逻辑（含 Blob 解析、文件名提取）
- [x] 前端 `ResultTable.tsx` 新增 CSV/JSON 下拉导出按钮
- [x] 前端 `execute.tsx` 查询成功后展示 AI 询问 Alert，支持一键导出
- [ ] 手工联调：真实数据库 → 执行查询 → 点击导出 → 文件内容正确
- [ ] 手工联调：查询空结果 → 不应允许导出或给出合理提示
- [ ] 手工联调：超大结果集 → 验证无 OOM / 无超时
- [ ] 未来：补充单元测试（`tests/unit/test_export_service.py` 等）

---

## 9. 快速使用

```bash
# 导出 CSV（快速路径，复用已拿到的结果）
curl -X POST "http://localhost:8000/api/v1/dbs/my_db/query/export" \
  -H "Content-Type: application/json" \
  -d '{
    "sql": "SELECT * FROM users",
    "format": "csv",
    "rows": [{"id":1,"name":"Alice"}],
    "columns": [{"name":"id","dataType":"INTEGER"}, {"name":"name","dataType":"TEXT"}]
  }' \
  -o users.csv

# 检测导出意图
curl -X POST "http://localhost:8000/api/v1/dbs/query/export-intent" \
  -H "Content-Type: application/json" \
  -d '{"prompt": "帮我把这个结果导出为 csv"}'
# → {"is_export": true, "format": "csv", "message": "已为您生成 CSV 格式的导出文件。"}
```
