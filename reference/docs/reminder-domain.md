# 胖墩儿提醒领域模型 v1

## 边界

- 提醒时间只能来自老人或亲属的明确设置。
- 大模型不能创建、修改、取消任务，不能改变重要等级或超时规则。
- 每日任务不超过 10 个，其中重要任务不超过 5 个。
- 老人端断网时仍创建提醒实例和事件，联网后按 `event_uuid` 幂等同步。

## 单次提醒状态机

```text
scheduled --trigger--> triggered --complete------> completed
                               |--snooze---------> snoozed --trigger--> triggered
                               |--request_help---> help_requested
                               `--timeout--------> missed

scheduled/snoozed --cancel--> cancelled
```

`completed`、`help_requested`、`missed`、`cancelled` 是终态，不允许客户端重新打开。
如果任务需要重新执行，应生成新的 `reminder_occurrence`，而不是篡改旧记录。

## 异常规则

- `help_requested`：立即产生异常单并通知绑定亲属。
- `missed`：到达 `timeout_minutes` 且仍未确认时产生异常单。
- `snoozed`：不产生异常，但最多 3 次，每次 5～60 分钟。
- `completed`：不产生异常。

## 一致性要求

1. 每个状态变化必须先落老人端本地数据库，再写入本地 outbox。
2. 云端以 `event_uuid` 去重，重复上传返回同一结果。
3. 云端状态更新使用 `state_version` 乐观锁，拒绝旧版本覆盖新状态。
4. `reminder_events` 只追加，不更新、不删除；当前状态是事件处理后的投影。
5. 家属确认和解决异常也必须写事件流水，不能只修改一列状态。
