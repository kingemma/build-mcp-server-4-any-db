# GraphJin 是怎么查数据库的

> 版本基线：**v3.21.16**（commit `b60d3fc5b0a51492c5adbbc13244fb66e4776d26`，Go 1.25.5）
> —— 与本项目 `binaries/graphjin-x86_64-pc-windows-msvc.exe` 同一版本、同一份源码。
>
> 结论来源：源码阅读 + 本机实测（SQLite 示例库，`debug` 日志里的真实 SQL 原文）。
> 不是推测；凡是推导出来的部分会明确标注「推导」。

## 0. 一句话结论

GraphJin **不写 Go 侧的 ORM 映射**，也不做「多次查询 + 内存拼装」。

它把一条 GraphQL 请求编译成 **一条 SQL**，让**数据库自己**把整棵结果树拼成一个 JSON 文档返回。
Go 侧只做一件事：`QueryRowContext` 读出那一行（一个 `[]byte`），原样回给客户端。

```
GraphQL 文本 ──parse──> 语法树 ──compile──> QCode(IR 树) ──render──> 1 条 SQL
                                                                      │
                                                    database/sql ─────┘
                                                          │
              [ {"users":[{...,"orders":[{...,"product":{...}}]}, ...]} ]  ← 数据库返回的单个 JSON
                                                          │
                                                   原样透传（不再解码/重组）
```

## 1. 五段流水线（含代码位置）

| 阶段 | 位置 | 做什么 |
|:---|:---|:---|
| ① 入口 | `core/api.go:1036` `(*graphjinEngine).query` | 拿 role（`gstate.go:90` 从 ctx 里解析），建 `gstate` |
| ② 解析 | `core/internal/graph/parse.go` `graph.Parse` | 手写 lexer+parser，产出 `graph.Operation`：字段扁平列表、`ParentID` 标记父子、参数、变量定义 |
| ③ 编译成 IR | `core/internal/qcode/qcode.go:565` `Compiler.Compile` | 查 schema、校验 role、把每个字段变成 `Select` 节点（`Where`/`OrderBy`/`Paging`/`Children`），产出 `QCode` |
| ④ 渲染 SQL | `core/internal/psql/query.go:223` `CompileQuery` + `core/internal/dialect/*` | 按方言把 `QCode` 树渲染成**一条** SQL 字符串，同时登记 `Metadata`（参数顺序、类型） |
| ⑤ 执行 | `core/gstate.go:783` `(*gstate).execute` → `:989` → `scanJSONRow` | `conn.QueryRowContext(sql, args...)` 扫进 `[]byte`，`s.data` 就是最终 JSON |

编排在 `core/gstate.go:481` `compileAndExecuteWrapper`：

```go
s.compile()          // ③+④：qcc.Compile → pc.Compile，得到 st.sql / st.md
s.execute(c, conn)   // ⑤：一次 QueryRow，取回整棵树的 JSON
// 之后才是：远端 join（HTTP）、跨库 join、Hasura 兼容 reshape、缓存、加密
```

## 2. 关键设计：一次往返、一行、一个 JSON

### 2.1 实测：真实 SQL 原文

请求（`POST /api/v1/graphql`）：

```graphql
{ users(limit: 2) { id name orders { id qty product { name price } } } }
```

`log_level: debug` 打出的 SQL（SQLite 方言，原文未改）：

```sql
/* action='',controller='graphql',framework='graphjin' */
SELECT json_object('users', (
  SELECT COALESCE(json_group_array(json("json")), '[]') AS json
  FROM (
    SELECT json_object('id', __sr_0.id, 'name', __sr_0.name, 'orders', json(__sr_0.orders)) AS "json"
    FROM (
      SELECT "users_0"."id" AS "id", "users_0"."name" AS "name",
        (SELECT COALESCE(json_group_array(json("json")), '[]') AS json
         FROM (
           SELECT json_object('id', __sr_1.id, 'qty', __sr_1.qty, 'product', json(__sr_1.product)) AS "json"
           FROM (
             SELECT "orders_1"."id" AS "id", "orders_1"."qty" AS "qty",
               (SELECT json_object('name', __sr_2.name, 'price', __sr_2.price) AS "json"
                FROM (
                  SELECT "products_2"."name" AS "name", "products_2"."price" AS "price"
                  FROM (
                    SELECT "products"."name", "products"."price"
                    FROM "main"."products" AS "products"
                    WHERE (("products"."id") = ("orders_1"."product_id"))
                    LIMIT 20
                  ) AS "products_2"
                ) AS "__sr_2"
               ) AS "product"
             FROM (
               SELECT "orders"."id", "orders"."qty", "orders"."product_id"
               FROM "main"."orders" AS "orders"
               WHERE (("orders"."user_id") = ("users_0"."id"))
               LIMIT 20
             ) AS "orders_1"
           ) AS "__sr_1"
         ) AS "__sj_1"
        ) AS "orders"
      FROM (SELECT "users"."id", "users"."name" FROM "main"."users" AS "users" LIMIT 2) AS "users_0"
    ) AS "__sr_0"
  ) AS "__sj_0"
)) AS "__root"
FROM ((SELECT 1)) AS "__root_x"
```

读法：

- 最外层是**一个** `SELECT ... AS "__root"`，`FROM` 一张假表 —— 保证「没有行」时也能返回一个 JSON 对象，而不是 0 行。
- 每个 GraphQL 字段对应 JSON 的一个 key（`json_object('id', ...)` / `'orders', ...`）。
- 列表字段 = `json_group_array` 聚合；单对象字段 = 直接 `json_object`（`Singular` 时 `renderPluralSelect` 直接 return）。
- **父子的连接条件被编译进子查询的 `WHERE`**（`WHERE orders.user_id = users_0.id`），不是 SQL `JOIN`。这是 `qcode` 里 `setRelFilters`（`qcode.go:1035`）干的：关系谓词就是 `WHERE` 的一个 AND 条件。
- 每个 `Select` 默认带 `LIMIT 20`（`qcode.go:1319`），GraphQL 的 `limit` 只是覆盖它。
- 全程**没有任何用户值拼进 SQL**：见 2.4。

### 2.2 方言差异：同一棵 IR 树，不同 JSON 函数

| 方言 | 根节点 | 列表聚合 | 嵌套实现 |
|:---|:---|:---|:---|
| PostgreSQL | `SELECT jsonb_build_object(...) AS "__root" FROM (SELECT true) AS "__root_x"` | `COALESCE(jsonb_agg(__sj_N.json), '[]')` | `LEFT OUTER JOIN LATERAL (...) ON true`（`postgres.go:59-88`） |
| MySQL / MariaDB | `json_object(...)` | `json_arrayagg(...)` | MySQL 走 `LATERAL`（`mysql.go:736` 直接返回 true，不判版本，5.7 会出问题）；MariaDB 走内联相关子查询 |
| SQLite | `json_object(...)` | `json_group_array(json(...))` | 无 LATERAL → 内联标量子查询（上面实测那条） |
| MSSQL | `SELECT ... FOR JSON PATH` 前缀/后缀 | `JSON_QUERY`/子查询 | 无 LATERAL，且 CTE 必须放在最外层 |
| Oracle | `json_object(... KEY 'x' VALUE ...)` | `json_arrayagg(...)` | 12c+ 有 LATERAL（`oracle.go:724`） |
| Snowflake / BigQuery / Redshift | `OBJECT_CONSTRUCT(...)` | `ARRAY_AGG` | 走 Snowflake 系路径，无 LATERAL |
| MongoDB / Cassandra / ClickHouse | 不生成 SQL：`CompileFullQuery` 直接产出 **JSON 查询 DSL**（`{"Operation":"query","Root":...}`） | — | 由各自 `driver.Connector`（`sql.OpenDB`）执行，仍然只回一行 JSON；且只支持单根 |

也就是说：**「GraphQL → 一棵 IR → 各 DB 的原生 JSON 能力」** 是这个项目的核心抽象，`dialect.Dialect` 接口（`core/internal/dialect/dialect.go`）就是这条分界线。

> PostgreSQL 那条是按 `postgres.go` 的渲染顺序推导出的等价形态（本机没有 PG 实例，未实测原文）：
> `SELECT jsonb_build_object('users', "__sj_0"."json") AS "__root" FROM (SELECT true) AS "__root_x"
> LEFT OUTER JOIN LATERAL ( SELECT COALESCE(jsonb_agg("__sj_1"."json"),'[]') AS "json" FROM (...) AS "__sj_1" ) AS "__sj_0" ON true`

### 2.3 执行：真的只有一次 QueryRow

`core/gstate.go:985-1048`（单语句路径）→ `core/api.go` 里的 `scanJSONRow`：

```go
row = conn.QueryRowContext(ctx, query, args...)
return data, row.Scan(&data)   // data []byte，整棵树
```

- 连接来自 `*sql.DB`（`db.Conn(ctx)`，`gstate.go:694-709`），事务请求则走 `*sql.Tx`；连接池参数在 `serv/db.go:150-153`（`PoolSize` / `MaxConnections` / 生命周期）。
- 带 `retryOperation`（`core/retry.go`）包一层，按方言判断可重试错误。
- 带 OpenTelemetry span（`Get Connection` / `Execute Query`），`enable_tracing` 时把耗时回给客户端。
- 空结果就是 `sql.ErrNoRows` → 返回 `null`，不是错误。
- 多语句脚本只有 SQLite/Snowflake 之类需要（`dialect.SplitQuery`），按 `;` 切开顺序执行，最后一条 SELECT 的结果作为响应（`gstate.go:809-983`）。

### 2.4 参数绑定

`psql` 在渲染时把每个值登记进 `Metadata`（`AddParam`），执行前 `gstate.argList`（`args.go`）按登记顺序从请求变量取值、按类型转换，最后作为 `args` 传给驱动：

- PostgreSQL / Snowflake：`$1, $2 ...`（`BindVar`，`postgres.go:614`）
- MySQL / SQLite / MSSQL 等：`?` 或 `@p1`

实测带变量的请求，日志里的 SQL 就是 `WHERE (("users"."id") = ?)`，值不在 SQL 里。
所以 **SQL 文本只由「schema + 角色 + 查询形状」决定**，值永远走占位符 —— 这直接支撑了三件事：预编译语句复用、按 SQL+参数做片段缓存、以及 SQL 注入面收敛。

### 2.5 权限是编译进 SQL 的，不是事后过滤

这是它作为「MCP 网关」最值钱的地方：

| 机制 | 实现 | 效果 |
|:---|:---|:---|
| 角色行级过滤 | `qcode.addFilters`（`qcode.go:1434`）把 role 配置里的 filter 编译成 `WHERE` 的 AND 条件 | 越权行**在数据库里就没被选中**，不依赖应用层丢弃 |
| 表/字段被禁 | `SkipTypeBlocked` / `SkipTypeUserNeeded` → `RenderJSONNullField`（`postgres.go:1048`） | 字段直接渲染成 `null`，SQL 里根本不含该列 |
| 根被禁 | `sourceModeBlockedRootError`（`gstate.go:750`） | 返回 `unauthorized: table X is blocked for role Y` |
| 保留角色 | `isReservedRoleName`（`gstate.go:178`） | `__` 开头的角色必须由服务端授权器放行 |
| 只读库 | `readOnlyDatabaseMutationError`（`gstate.go:558`） | 写请求在编译后就拒，不落库 |

`roles` 里的 `tables: [{name, read: true, filters: [...]}]` 最终都变成了 SQL 文本的一部分 —— 所以审计一条 SQL 就能审计权限（`gj.ExplainQuery` 就是干这个的）。

## 3. 写操作也是单语句

`psql/mutate.go`：插入/更新/删除被渲染成**可写 CTE**，再在同一语句里 SELECT 出 JSON：

```sql
WITH "users" AS (
  INSERT INTO "public"."users" (...) VALUES (...) RETURNING *
)
SELECT jsonb_build_object('users', ...) AS "__root" FROM (SELECT true) AS "__root_x" ...
```

- PostgreSQL 用 `RETURNING` + 可写 CTE；MySQL 没有 `RETURNING`，用 `LAST_INSERT_ID()` 再查一次（`SupportsReturning()` 控制）。
- `insert ... on_conflict` 的 `get` 模式、多行批量插入（`m.Multi`）、Hasura 风格 `insert_users_one` 都在这一层适配。
- 一次 mutation 里的多个根共享一条语句，事务性由数据库保证。

## 4. 缓存与订阅

- **片段缓存**（`cache_fragment.go`）：key = `dbName + SQL + args + schema hash`，命中就完全跳过数据库；未命中时才 `QueryRow`。
- **响应缓存 + SWR**：`gstate.tryCacheSet` / `submitSWRRefresh`，带过期后台刷新、按行失效（mutation 后 `InvalidateRows`）。
- **订阅**（`core/subs.go`，`core.Subscribe`）：不是数据库推送，而是**服务端轮询**——最小间隔 `200ms`（`minPollDuration`），用同一个编译后的 SQL 反复重跑，只把变化的行推给客户端。

## 5. 多库

`gstate.compileQueryForRole`（`gstate.go:305`）会先只解析根字段，按 `tables[].database` 分组：

- 一个库 → 照常单语句；
- 多个库 → `executeParallelRoots`：每个库各编译一次、各自一条 SQL、**并行**执行，再在 Go 里把 JSON 片段拼起来；
- 跨库「关系」→ `execDatabaseJoins`，本质是进程内再做一次编译+查询（类似应用层 join）。

## 6. 性能画像（重要）

优点：

- **网络往返 = 1 次**（单库单语句），没有 N+1 往返；
- 结果在数据库内直接成型，Go 侧零反序列化、零结构体映射，`[]byte` 直出；
- 连接、事务、重试、追踪都在一层里，行为可预测。

代价：

- **嵌套 = 相关子查询**，逻辑上仍是「每个父行一次子查询」。`orders` 10 万行、每行挂 3 层子查询时，压力全在数据库的索引与优化器上，而不是网络；
- JSON 组装发生在数据库进程里（`jsonb_agg` 的 CPU/内存成本）；
- 每个 `Select` 默认 `LIMIT 20`，深层嵌套时中间结果会被截断（这是设计，不是 bug）；
- 没有 `LATERAL` 的方言（SQLite / MariaDB / MSSQL / Snowflake）会生成很深的标量子查询嵌套，SQL 可读性和优化空间都更差。

## 7. 想自己验证

```powershell
# 1) 起服务（sqlite 用 sources 写法；legacy 的 database: 在 sources 模式下会被拒）
# config/dev.yml: sources: [{name: app, kind: database, type: sqlite, path: ...,
#                            default: true, access: {read: public}}]
.\binaries\graphjin-x86_64-pc-windows-msvc.exe serve --path .\config

# 2) 发一条查询
curl.exe -s http://127.0.0.1:8099/api/v1/graphql -H 'content-type: application/json' `
  -d '{\"query\":\"{ users(limit:2){ id name orders { id qty product { name price } } } }\"}'

# 3) 看 SQL（log_level: debug 时整条 SQL 会打出来）
#    => INF > query ... sql=/* action='',controller='graphql' ...
```

## 8. 对本项目的启示

1. **MCP 层的权限设计必须落到 `sources[].access` / roles filter 上**，因为那是唯一进入 SQL 的地方；在 Node 侧过滤行是无效的（数据已经出库了）。
2. **「AI 一次工具调用 = 一条 SQL」**：这正是本项目把 GraphJin 当 sidecar 的价值 —— 可审计、可限流、可 explain，而不是让模型自由拼 SQL。
3. **深度是主要风险**：本体论（ontology）如果把关系链设计得太深，每次 MCP 调用都会变成多层相关子查询；给 AI 的 `query_catalog`/关系提示应鼓励「宽而浅」。
4. **SQLite 只适合 demo**：无 LATERAL，嵌套 SQL 又长又慢；面向真实用户应默认 PostgreSQL/MySQL。
5. **调试入口**：`log_level: debug` 打全文 SQL，`gj.ExplainQuery` 给结构化的 `explain`，这两个是排障最快的路径。
