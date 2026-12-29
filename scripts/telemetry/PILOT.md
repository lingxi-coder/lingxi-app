# 匿名试点操作手册

由一名记录员维护一个独立试点库，使用 Python 3.9+。不读取 Firebase、OTLP 或聊天记录。先征得参与者同意，再发放随机参与码。参与者自行保留同一码，换设备也沿用。库内不保存姓名、账号、设备、任务内容或结果文本。随机码和时间仍可关联多次行为，限制原始库及终端记录的访问，只分发汇总，试点结束按约定清理。

从 lingxi-app 根目录执行，数据库放在仓库外的私有目录。已有试点请将 PILOT_DIR 指向原数据库所在目录，继续使用原文件。

```sh
PILOT_DIR="${PILOT_DIR:-$HOME/.anonymous-pilot}"
mkdir -p -m 700 "$PILOT_DIR"
pilot() { python3 scripts/telemetry/pilot.py --db "$PILOT_DIR/january.sqlite" "$@"; }
pilot init
pilot new-key
```

先把 new-key 返回的 key 保存在私有记录中作为参与码 U，然后登记。每个独立业务目标再生成并保存一个新的任务码 T。只使用本试点生成的随机 UUIDv4，勿复用账号、设备或其他系统的标识。

```sh
U='替换为已保存的参与码'
pilot enroll --consent --key "$U"
pilot new-key
T='替换为已保存的任务码'
pilot start "$U" --origin active --key "$T"
pilot confirm "$U" "$T" --useful
pilot report
```

- 登记前先保存码。终端断开或回执丢失时，使用原码、原参与者和原来源重放登记命令。已提交的登记返回原回执和原时间，未提交的登记在重放时创建。确认可用原 U 和 T 重放。更换来源、跨人或混用参与码和任务码会被拒绝。
- 旧台账无需迁移，已有 participant 和 task 可直接作为对应的 key。新版 enroll 和 start 均要求显式传入 --key。重试、补充信息、跨会话续做沿用原 T。记录员仍须核实是否同一人、同一目标，丢失原码后另发新码无法自动去重。
- --at 和 --as-of 使用 YYYY-MM-DDTHH:MM[:SS[.ffffff]] 加 Z 或 ±HH:MM，偏移绝对值最多 14:00，分钟须小于 60，小数秒允许 1 至 6 位。
- 自主发起用 active。引导、提醒或协助发起用 assisted，可建立首次成功，不能贡献主动复用。自动运行、模型回复和审批不建任务。
- 仅当参与者明确确认业务目标已完成且结果有用时执行 confirm。失败、取消或尚未验证的任务保持未确认。重复确认返回原时间。正式库使用记录时的系统时钟，需现场登记。
- 首次有用确认时间为 t。按实际经过时长，D7 要求另一项主动任务的发起和有用确认都在 [t+168h, t+192h) 内。辅助指标 D1–D7 采用 [t+24h, t+192h)。跨日任务仅在覆盖发起和完成的窗口内计入，避免将之前发起的任务算作当天主动返回。
- 两项均按人去重，分母为 t+192h 不晚于快照的用户数 mature_users。pending_users 和 no_useful_task 分开列出。rate 为 0 到 1 的比例，分母为零时为 null。
- 2027 年 1 月 10 日太平洋时间 09:00 到达后，执行 `pilot report --as-of 2027-01-10T09:00:00-08:00`。首次有用任务最晚确认时间为 1 月 2 日 09:00（含）。提前执行会拒绝，日常使用 `pilot report` 看当前进度。

## 回归

`python3 -m unittest discover -s scripts/telemetry -p test_pilot.py -v` 创建临时库并跨进程调用真实命令。只有 `init --simulation` 创建的库允许写入时指定 `--at`，所有输出标明 mode。六人样例应有 4 人成熟，D7 为 1/4，D1–D7 为 2/4。模拟结果不能作为产品留存证据。


测试逐一检查 24、168、192 小时及观察期成熟点前后各一微秒和边界本身。变异测试在临时目录内分别翻转四个比较条件，每个变体都必须触发对应断言失败，原文件保持不变。
