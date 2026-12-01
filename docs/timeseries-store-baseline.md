# 时序库事实基线：ClickHouse 25.3（2026-12-01 真机实测）

> 目的：为「非结构化数据与时序数据的本体构建」确定原始数据层。
> 所有结论均来自本机实测命令与真实输出，不是文档推导。
> 平台自身的本体与元数据仍留在 SQLite；ClickHouse 只存时序原始点。

## 1. 环境

| 项 | 实测值 |
|:--|:--|
| Docker | 29.1.3（build f52814d） |
| Docker Compose | v2.40.3-desktop.1 |
| WSL | Ubuntu，默认版本 2 |
| Node | v24.12.0（内置 `fetch`，无需 npm 驱动） |
| 镜像 | `clickhouse/clickhouse-server:25.3`，实际版本 `25.3.14.14` |

Docker Desktop 已安装，但初始状态 daemon 未运行（npipe 不存在），需先启动
`C:\Program Files\Docker\Docker\Docker Desktop.exe` 才能实测。

## 2. 可复现的启动方式

```bash
docker run -d --name mcpb-ch-baseline \
  -p 18123:8123 \
  -e CLICKHOUSE_SKIP_USER_SETUP=1 \
  clickhouse/clickhouse-server:25.3
```

**坑位 1**：该镜像的 `default` 用户默认要求密码。不加
`CLICKHOUSE_SKIP_USER_SETUP=1` 时，任何查询都报：

```
Code: 194. DB::Exception: default: Authentication failed ...
(REQUIRED_PASSWORD) (version 25.3.14.14 (official build))
```

平台接入时应显式配置用户/密码，或在自建实例上关闭该校验；不要假设默认无密码。

**坑位 2**：探针 `/ping` 不校验认证，所以 `ping: ok` 不代表查询可用。
必须用 `SELECT version()` 验证真实可达性。

实测：

```
$ curl.exe -sS 'http://127.0.0.1:18123/?query=SELECT%20version()'
25.3.14.14
```

## 3. 表结构与写入

被测表按「实体 + 信号 + 时间」排序，对应机器人/传感器的典型查询形态：

```sql
CREATE DATABASE IF NOT EXISTS mcpb_baseline;

CREATE TABLE IF NOT EXISTS mcpb_baseline.signals (
  entity_id LowCardinality(String),
  signal    LowCardinality(String),
  ts        DateTime64(3),
  value     Float64,
  tags      Map(String, String)
) ENGINE = MergeTree
  PARTITION BY toYYYYMM(ts)
  ORDER BY (entity_id, signal, ts);
```

写入走 HTTP 接口的 `JSONEachRow`，一次 POST 多行：

```bash
curl -X POST 'http://127.0.0.1:18123/?query=INSERT%20INTO%20mcpb_baseline.signals%20FORMAT%20JSONEachRow' \
  --data-binary '<json lines>'
```

实测 3 行样例写入后按时间范围聚合：

```
signal          n   lo     hi    avg_v
joint_1_angle   2   12.5   13.1  12.8
joint_2_angle   1   -4.2   -4.2  -4.2
```

`DateTime64(3)` 接受 `YYYY-MM-DD HH:MM:SS.mmm` 格式（Node `toISOString()`
去 `T`/`Z` 后即可用）。

## 4. Node 无驱动直连（关键结论）

用 Node 内置 `fetch` 直接打 HTTP 接口即可，不需要引入 clickhouse 客户端依赖：

```
node-fetch INSERT status=200 ms=62       // 10000 行 JSONEachRow
node-fetch SELECT count=10003
```

磁盘占用与压缩（10003 行、2 个 active part）：

```
rows  on_disk   ratio
2     119.40 KiB 0.347
```

**结论**：平台接入 ClickHouse 只需一个 HTTP 端点 + 数据库/用户/密码配置，
与现有「离线可运行、少依赖」的定位相容。

## 5. 对实现方案的约束

1. 时序原始点写 ClickHouse；本体与数据形态元数据仍写平台自己的 SQLite，两者不混库。
2. 连接配置最少需要 `host` / `port` / `database` / `user` / `password` / `table`。
   `CLICKHOUSE_SKIP_USER_SETUP` 是实测便利开关，不作为产品默认值。
3. 表排序键固定为 `(entity_id, signal, ts)`，分区按 `toYYYYMM(ts)`；
   这样「某设备某信号在某时间窗口」是主键顺序扫描。
4. 写入用 `JSONEachRow` 批量 POST，单次批量大小需可配（实测 1 万行 62ms）。
5. 写入前必须做 `SELECT version()` 探针；`/ping` 不足以判定可用。
6. 非结构化原文不走 ClickHouse：按用户决策落平台数据目录，库里只存路径与元数据。
