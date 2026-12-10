---
title: "LLM-Eval-Lab 04：用 τ²-bench 评测 Agent"
pubDate: 2026-12-10
slug: llm-eval-lab-week-4
draft: false
description: "跟着 Retail 换货案例复习工具调用、终态和轨迹评分、离线金丝雀测试及四条真实失败。"
displayTitle: "LLM-Eval-Lab 04 · Agent 任务评测"
tags: ["大模型评测", "Agent", "τ²-bench"]
categories: ["大模型评测"]
series: "LLM-Eval-Lab"
seriesOrder: 4
---

> Week 4｜Tool Calling、多轮交互、环境评分、轨迹解析与金丝雀测试\
> 第四周核心实验完成于 2026-12-10。\
> 项目：[LLM-Eval-Lab](https://github.com/IMaLLinn/LLM-Eval-Lab)

## 0. 从检查回答到检查操作结果

前三周评测的是模型能否正确回答问题。但很多实际业务并不只需要回答，还需要执行操作。

例如用户说“帮我换掉订单中的键盘和智能温控器”。普通问答模型可能详细解释换货流程，却不能真正修改订单。企业客服 Agent 则需要验证用户身份、查询订单、读取商品库存、确认需求、调用换货工具，最后确认任务成功。

因此，Agent 评测不能只看最后一句话是否合理，还要检查环境状态是否发生了正确变化。

```text
单轮评测：问题 → 模型回答 → 评分

Agent 评测：用户任务 → 模型决策 → 工具调用 → 环境返回
                         ↑                       ↓
                         └────── 更新上下文 ──────┘
                                      ↓
                             结束任务 / 官方评分
```

第四周目标是使用官方 τ²-bench Retail 场景完成一个小规模、真实、可复现的 Agent 评测原型，而不是从零实现一个电商客服系统。先完成冒烟试验，再解析真实轨迹、验证数据库评分机制，最后执行 3 道任务各 3 次的正式工程验证。

## 1. 第一步：Agent 到底是什么？

Agent 不一定是一种新的模型。一个普通 LLM 在外部程序提供工具、状态管理、执行循环和停止条件后，就可以成为具有任务执行能力的 Agent。

它的关键不是“连续调用模型很多次”，而是每次调用都可能基于当前状态决定下一步：继续询问用户、查询数据、执行操作，或者结束任务。

在本项目的 Retail 场景中有三种主要状态：

- 对话状态：用户说了什么、Agent 已经询问和确认了什么。
- 环境状态：订单、商品、用户资料等模拟数据库信息。
- 任务控制状态：已执行步数、工具错误数、是否结束、是否超时。

Agent 可能使用相同的底层模型完成很多不同任务。工具描述、业务策略、上下文和控制逻辑都是系统表现的一部分。所以评测 Agent 与评测一个裸模型不是一回事。

**面试需要知道：** Agent 的能力来自模型与系统的组合。模型负责选择行动及参数，外部执行器负责真实执行工具。不能把模型输出的自然语言承诺当成操作已经完成的证据。

### 读 Agent 评测报告时先认清六个术语

| 术语 | 在本轮 Retail 评测里指什么 |
| --- | --- |
| Task | 一道用户任务，定义目标、初始条件和通过标准 |
| Trial | 同一道任务从初始数据库出发的一次完整运行，可能有多次对话与工具调用 |
| Grader | 读取环境终态或轨迹并按任务条件给分的评分器 |
| Transcript / Trajectory | 试次内的完整交互记录，含消息、工具请求与结果 |
| Outcome | 任务执行后实际产生的结果，例如订单里登记了哪些换货 |
| Evaluation harness | 装载任务和配置、运行模拟、评分并留存记录的整套程序 |

一张记录可以同时有正常结束原因、无工具报错和失败的业务终态。它们分别描述流程停在哪、工具是否执行、目标是否达成。能力评测可以用难题找系统边界，回归评测则用稳定任务检查旧行为。想把本轮查到的失误变成回归用例，需要固定任务初始状态和成功条件，升级后才有同题可比的结果。 [Anthropic 的 Agent 评测术语与指标](https://www.anthropic.com/engineering/demystifying-evals-for-ai-agents)

## 2. 第二步：Tool Calling 是怎样实现的？

假设一个电商环境提供两个工具：

```python
get_order(order_id)
cancel_order(order_id, reason)
```

这只是教学用的简化工具名，官方 Retail 框架有自己的完整工具定义。模型收到用户请求后，生成结构化的工具调用请求，例如：

```json
{
  "name": "get_order",
  "arguments": {"order_id": "A001"}
}
```

执行器先检查工具是否存在、参数是否有效、是否有权限执行，再真正调用 Python 函数，并把结果返回给模型：

```json
{"order_id": "A001", "status": "pending"}
```

模型由此获知订单尚处于待处理状态，但这不代表可以立即取消。它还需要按业务规则验证身份、检查订单归属、获取取消理由和用户确认。条件满足后才能请求写入工具。

### Tool Calling 和普通输出 JSON 的区别

模型生成一段 JSON 字符串并不意味着工具已经执行。真正的工具调用需要外部程序识别调用意图，并将结构化参数交给已注册工具。执行成功与否还需要工具返回结果确认。

用伪代码描述基本循环：

```python
# 示意代码：不直接对应 τ²-bench 内部实现。
for step in range(max_steps):
    response = model(messages, tools=tool_definitions)
    messages.append(response)

    if response.tool_calls:
        for call in response.tool_calls:
            result = execute_registered_tool(call)
            messages.append(result)
    else:
        user_message = user_simulator(messages)
        messages.append(user_message)
        if is_stop_message(user_message):
            break
```

实际业务还需要处理 tool_call_id、消息顺序、参数校验、权限、错误恢复、并行工具约束和停止条件等问题。在 Retail 规则中，Agent 应一次只调用一个工具，且不能在同一条消息既输出给用户的文本又发起工具调用。

读轨迹时先找到模型发出的结构化 `tool_calls`，再沿调用 ID 找对应的工具结果。用教学示例的 `get_order` 查到订单处于 `pending`，只确认了当时状态。如果后面只出现一句「已提交取消」，没有相应的写入调用和返回，就回到初始状态与终态核对。若出现写入调用且工具未报错，仍要核对写入对象、参数、用户授权和最终状态。

### Read 与 Write 工具

| 类型 | 作用 | 例子 |
| --- | --- | --- |
| Read | 查询信息，不应该修改业务状态 | 查询订单、查询库存、查询用户 ID |
| Write | 修改业务状态 | 取消订单、换货、修改地址 |

一个常见误区是认为“工具没报错”就代表任务成功。工具执行成功只能说明该次操作可执行，参数可能仍不符合用户目标。例如工具成功换了两件商品，但用户最终只想换一件，整个任务仍然失败。

写入工具通常比读取工具需要更严格的授权、确认和幂等设计。网络失败后不能盲目重复写入操作，否则可能出现重复退款、重复下单等副作用。

## 3. 第三步：为什么使用 τ²-bench？

如果从零开发 Agent Benchmark，需要构建一套完整环境：任务、模拟用户、工具、数据库、业务规则、终态验证和日志记录。这对于一个评测学习项目来说成本过高。

因此本项目固定官方 [τ²-bench](https://github.com/sierra-research/tau2-bench) 的 v1.0.1，实际提交 `fc0055dc4e0a316c3f83133267fbd6faaa770992`。固定提交比仅写“使用最新版”更可靠，框架未来升级时评分机制和任务集都可能变化。

### 框架的五个关键部分

| 部分 | 作用 |
| --- | --- |
| Task / User Scenario | 定义用户目标、已知和未知信息、预期结果 |
| User Simulator | 使用模型扮演用户，逐步提供信息和确认 |
| Agent | 被测系统，由 LLM 与工具调用逻辑组成 |
| Environment / Policy | 模拟数据库、业务工具和必须遵守的规则 |
| Evaluator | 根据任务指定的奖励依据评价结果 |

本轮使用 Retail 文本半双工模式。论文中的双控场景以 Telecom 为例，Agent 和模拟用户可以各自操作共享环境，用户侧操作也会改变下一步能看到的状态。本文的 Retail 对话由双方轮流发言，换货写入由客服 Agent 侧的工具执行。实验范围只有这组 Retail 文本任务。 [τ²-bench 论文](https://arxiv.org/abs/2506.07982)

在任务对象里读 `reward_basis` 时，还要对照实际配置的检查条目和结果里的 `reward_info`。这样才能从满分判断哪些行为已经由评分器核验。本轮正式任务的奖励项和实际断言配置见第 9 节。

### 为什么用户模拟器也需要固定？

真实用户可能表达不清、改口或接受错误方案。为了批量评测，框架用另一个模型模拟用户，按照任务指定的信息和目标与 Agent 互动。

因此最终得分不仅受 Agent 影响，还受到 User Simulator 的行为影响。比较不同 Agent 时必须固定用户模拟器型号、参数、任务和初始环境。即使固定温度和随机种子，远程服务也未必能保证逐字确定性。

本轮为了低成本工程验证，Agent 和 User Simulator 都使用 `dashscope/qwen-flash-2025-07-28`。这可以验证流程，但同家族模拟器可能有共同偏差；不能将结果直接解释为真实客户环境下的普遍任务成功率。

## 4. 第四步：怎样评价一个 Agent？

Agent 评测主要可以从结果和过程两个角度观察。

### 4.1 Outcome Evaluation（结果评测）

结果评测关注任务是否真正完成，例如订单是否已经进入目标状态，商品是否正确换成用户要求的型号，退款方式是否符合预期。

简化示例：

```python
expected_status = "exchange requested"
actual_status = order["status"]
reward = int(expected_status == actual_status)
```

但仅检查订单状态还不够。即使状态已经变成 `exchange requested`，也可能更换了错误的商品或使用了错误的支付方式。官方 Retail 的数据库评估比较的是任务指定操作产生的目标数据库状态与实际轨迹重放产生的数据库状态，而不是只比较一个状态字符串。

### 4.2 Trajectory Evaluation（执行轨迹评测）

Trajectory 是完整执行记录，包含用户消息、模型回答、工具调用及其参数、工具返回、时间、费用和终止原因。

它可以回答以下问题：是否验证了用户身份？是否在用户确认前写入？是否用错工具？是否遗漏任务？是否发生无效重复操作？用户模拟器有没有偏离任务目标？

一个 Agent 可能最终结果正确，但过程中违反了业务规则；也可能先犯错，随后恢复并正确完成任务。轨迹检查和最终结果检查应分开报告。

### 4.3 不应该要求模型机械模仿参考路径

官方参考操作是构建目标状态及辅助诊断的依据。假设正确路径是先查询键盘，再查询温控器，而 Agent 先查询温控器再查询键盘。两次查询互不依赖，没有违反策略，最终状态也相同，那么合法替代路径应被接受。

这也是为什么结果评测不能直接等同于工具调用序列的逐项字符串匹配。某些任务确实有顺序约束，例如必须确认之后才允许写入，这些则应该作为业务规则单独评估。

在实际使用的官方版本中，每道任务通过 `reward_basis` 指定哪些评分组成计入最终 reward。不能认为所有动作检查和所有对话策略都已经由满分证明。

## 5. 第五步：安装环境与首次冒烟实验

### 5.1 为什么保留 pyenv，再使用 uv？

Windows 本机原有 pyenv 管理 Python 版本。`uv` 负责项目依赖和虚拟环境，二者并不冲突。将官方框架放在自己的仓库旁边，而不是把它的源代码全部复制进 LLM-Eval-Lab。

```text
W:\workplace\
├── LLM-Eval-Lab\
└── tau2-bench\
    └── .venv\
```

历史安装命令（PowerShell）：

```powershell
git clone --branch v1.0.1 https://github.com/sierra-research/tau2-bench.git
cd tau2-bench
pyenv local 3.12.10
python -m pip install uv
python -m uv sync --locked --python 3.12.10
```

实际安装时，`uv sync --locked` 报告项目版本为 1.0.1、原 lockfile 仍记录 1.0.0。最终允许 uv 更新锁定文件后成功安装：

```powershell
python -m uv sync --python 3.12.10
python -m uv run tau2 check-data
python -m uv run tau2 run --help
```

`--locked` 要求依赖锁定文件不发生改变，并非“无条件照旧安装”的开关。更改锁定文件可能影响实际依赖版本，正式复现应保留最终生成的 `uv.lock`。本轮报告明确记载 Python 3.12.10、LiteLLM 1.81.11；完整环境锁仍应在本地保存。

启动时曾出现 LiteLLM 无法从 GitHub 获取远程价格表的警告，但它回退到本地备用价格表，文本场景仍能正常启动。由此得到的美元费用属于估算，不能直接当作百炼的实际人民币账单。

离线复习时先找到已经保存的 `results.json`，可以直接跳到第 7 节。复现安装时在官方框架根目录运行 `python -m uv run tau2 check-data` 查看任务数据能否加载，再用 `python -m uv run tau2 run --help` 核对当前版本的参数。命令找不到时，先确认执行的是框架项目里的 uv 环境。对比两份结果前，用 `git rev-parse HEAD` 确认框架提交一致，再对照实际安装依赖。 [uv 的锁定和同步说明](https://docs.astral.sh/uv/concepts/projects/sync/)

### 5.2 为什么先只跑一道题？

正式运行前需要确认模型接口支持所需工具调用、用户模拟器可以交互、官方评分器可以执行、结果文件能正确保存。一次冒烟实验比直接跑大量任务更容易定位环境或模型兼容性问题。

下面是实际冒烟实验配置。密钥通过当前 PowerShell 进程环境变量提供，不应该公开：

```powershell
# 在 tau2-bench 目录执行；需先安全设置 DASHSCOPE_API_KEY。
python -m uv run tau2 run `
  --domain retail `
  --agent-llm dashscope/qwen-flash-2025-07-28 `
  --user-llm dashscope/qwen-flash-2025-07-28 `
  --num-tasks 1 --num-trials 1 `
  --max-steps 30 --max-concurrency 1 --max-retries 0 `
  --timeout 180 --seed 42 --save-to retail_smoke_v1
```

此命令会调用收费 API。`max_steps`、`timeout` 和 `max_retries` 控制试验范围，但并不是严格金额上限；框架内部还可能存在提供商层的尝试。运行前应检查余额与费用，并选择新结果目录，避免无意恢复旧实验。

冒烟真实结果为任务 0、官方 reward=1.0、耗时 17.537474 秒，5 次工具调用均匹配，工具返回无错误，用户正常停止。框架估算 Agent 费用 0.00298530 美元、用户费用 0.00022485 美元，总计 0.00321015 美元。这不是实际人民币支付金额。

## 6. 第六步：阅读第一次成功的真实轨迹

Task 0 要求用户换两件商品：机械键盘改为 clicky 轴、全尺寸，RGB 不可用时接受无背光；智能温控器改为 Google Home 兼容版本。

### 实际执行过程

| 顺序 | 轨迹动作 | 为什么要做 |
| --- | --- | --- |
| 1 | 用户提出两件商品换货请求 | 获得初始目标 |
| 2 | Agent 询问姓名和邮编 | 满足身份验证流程 |
| 3 | `find_user_id_by_name_zip` | 找到用户身份 |
| 4 | `get_order_details` | 确认订单归属、状态、原商品和支付信息 |
| 5 | `get_product_details`（键盘） | 查询可用规格，确认首选缺货 |
| 6 | `get_product_details`（温控器） | 查询兼容版本及库存 |
| 7 | Agent 汇总换货方案，计算退款 | 写入之前列明操作细节 |
| 8 | 用户确认 | 获得执行授权 |
| 9 | `exchange_delivered_order_items` | 真正执行模拟换货 |
| 10 | Agent 告知结果，用户 `###STOP###` | 结束任务 |

数据库中的原订单状态为 `delivered`，工具调用后变为 `exchange requested`，两件目标商品及支付方式符合预期。这里完成的是模拟换货申请，不是现实商品已经寄出或交付。

原商品总价为 272.33 美元 + 262.47 美元，新商品总价为 269.16 美元 + 249.01 美元，差价退款为 16.63 美元。这是模拟电商业务金额，与模型 API 调用成本无关。

### 为什么 Agent 比单轮回答消耗更多 Token？

每次模型调用都需要读取此前对话及工具返回。订单明细、商品规格和库存可能很长，随着交互继续，上下文也不断增加。

该次冒烟 Agent 八次有用量记录的响应，其输入 Token 依次为：

```text
4994 → 5054 → 5123 → 5810 → 7270 → 7897 → 8340 → 9162
```

总输入 53,650 Token，输出 757 Token。用户模拟器四次有用量响应，输入 3,105 Token，输出 174 Token。整次任务有 18 条消息，其中 12 条有模型用量记录；初始问候和工具返回不是每条都对应独立收费的 LLM 响应。

因此 Agent 成本需要累计整个任务中的 Agent 与 User Simulator 用量，不能只看最后一句回答或把消息数当成调用次数。正式业务系统也应区分 Agent 服务成本和用于评测的用户模拟器额外成本。

## 7. 第七步：解析官方 results.json，而不是重新实现框架

完成冒烟后，下一步不需要调用模型。直接读取官方结果文件即可学习数据结构：

```text
results.json
├── info                 # 模型、环境、全局配置、框架提交
├── tasks                # 本次任务清单及 evaluation_criteria
└── simulations          # 每次完整任务
    ├── task_id / trial / seed
    ├── duration
    ├── agent_cost / user_cost
    ├── termination_reason
    ├── reward_info
    │   ├── reward / db_check
    │   ├── action_checks
    │   └── reward_breakdown
    └── messages         # 原始执行轨迹
```

官方 `trial` 从 0 开始，而原项目统计函数使用 1、2、3。为避免重写统计工具，新增 `parse_tau2.py`，将官方结果转换为统一的 JSONL 核心字段。

### 7.1 解析器的最小实现思想

```python
reward_info = sim.get("reward_info") or {}
reward = reward_info.get("reward")
agent_cost = sim.get("agent_cost")
user_cost = sim.get("user_cost")

row = {
    "id": sim["task_id"],
    "trial": sim["trial"] + 1,
    "category": "agent",
    "latency": sim["duration"],
    "cost": (agent_cost + user_cost
             if agent_cost is not None and user_cost is not None
             else None),
    "currency": "USD",
    "termination_reason": sim["termination_reason"],
    "grading": {
        "pass": None if reward is None else reward == 1,
        "reward": reward,
        "db_match": (reward_info.get("db_check") or {}).get("db_match"),
    },
    "messages": sim["messages"],
}
```

这是教学片段，正式实现还保留 Agent 和 User 模型、LLM 参数、框架提交、随机种子、原始文件 SHA-256、工具调用数、工具错误数、完整官方评分详情。

评分缺失与官方奖励为 0 是两个不同状态。`reward=0` 是明确失败，`reward=None` 则需要说明评测未完成或缺少评分证据，不能自动当成错误。若官方奖励是 0.5，则保留原始奖励，但按照本轮预先固定的满分通过定义，二元 `pass=False`。

### 7.2 为什么还需要验证输入完整性？

和第三周一样，应从本次任务清单与试次配置构造期望集合 `(task_id, trial)`，拒绝重复记录、缺失试次和异常试次。检查 reward 范围和成本、延迟是否为非负有限值。最后才写出结果文件。

正式实现也阻止输出文件覆盖原始输入，并使用 SHA-256 保存原始轨迹来源。这里的内部完整性校验只能证明结果符合文件自身列出的任务；正式验收还应另行核对文件中的任务 ID 和配置是否与预先冻结的外部计划一致。

### 7.3 哪些指标可以复用？

第三周的 `pass_metrics()` 只要求题目 ID、1–3 试次和布尔评分，因此对于每题三次的 Agent 实验可以直接复用。

```powershell
# 在 LLM-Eval-Lab 目录，离线执行。
python scripts/parse_tau2.py `
  ../tau2-bench/data/simulations/retail_baseline_v1/results.json `
  runs/retail_baseline_v1.jsonl
python -c "from scripts.analyze import load_rows, pass_metrics; print(pass_metrics(load_rows('runs/retail_baseline_v1.jsonl')))"
```

不要直接运行上一周的整个 `analyze.py` 主程序。它包含 80 道 dev 的完整性校验、单轮任务的分片和发布门，不适用于 Agent。Agent 一次试次是完整任务，而不是单次模型调用；5 秒和 0.02 元等单轮门槛不能未经重新定义直接套用。

下载公开仓库后找不到上述 `results.json` 是正常的。正式运行的原始结果在作者本地，仓库提供的是脚本、配置说明和汇总报告。只复习时，可以用本页 9.1 节的 3×3 结果表走一遍统计。下面的示例手工把公开表转换成与解析器一致的最少字段，可直接用项目函数验证，无需 τ²-bench 环境和 API。

```python
from scripts.analyze import pass_metrics

results = {"0": [1, 0, 1], "1": [0, 1, 1], "6": [1, 0, 0]}
rows = [
    {"id": task_id, "trial": trial, "grading": {"pass": bool(outcome)}}
    for task_id, outcomes in results.items()
    for trial, outcome in enumerate(outcomes, start=1)
]
print(pass_metrics(rows))
```

输出应包含 `questions=3`、`requests=9`、`pass@1≈0.5556`、`pass@3=1.0`、`pass^3=0.0`。这里的 `bool(outcome)` 只用于手工录入的 0 和 1。真实解析流程先检查奖励是否缺失、是否为合法数值，再按预定标准把 `reward == 1` 映射为通过，不能直接对原始奖励做 `bool(reward)`，否则 0.5 也会被误判为通过。

同理，当前 `pass_metrics()` 假定每题三次，因此单试次冒烟只能验证解析与奖励，不应调用它计算正式三次通过率。

上面两条命令的预期结果是先打印「成功转换 9 条 Agent 评测记录」，再看到 3 道题、9 个试次，pass@1 为约 0.5556，pass@3 为 1，pass^3 为 0。若只持有冒烟文件，先转换到一个新的输出路径，再核对单行的 `id="0"`、`trial=1`、`grading.reward=1.0`、`tool_calls=5`。报缺少试次时，先核对是否读错文件或输入只有部分结果。解析器会拒绝覆盖原始输入，输出路径仍应选一个尚未使用的名字，避免覆盖已有派生文件。

## 8. 第八步：金丝雀测试与评分器重放

我们已经观察到官方评分器给第一次成功轨迹打了 1 分。但这还不能说明它能识别错误。如果评分器不管执行轨迹是什么都给 1 分，单个正例也会通过。

所以需要人为构造一些已知正确或错误的轨迹，交给官方评分器重新计算，验证它的判定是否符合预期。本项目称这组检查为 Canary Tests（金丝雀测试），其设计也借鉴 Mutation Testing（变异测试）的思路。

### 8.1 最重要的区别：不能直接修改 reward

如果把 `results.json` 中的 `reward` 从 1 改为 0，再运行解析器，只能证明解析器正确读取了 0。这不是官方评分器测试。

真正的测试应修改实际工具调用轨迹，并清除旧 `reward_info`，调用官方环境评分接口重新执行。官方环境分别重放参考操作和实际操作，比较目标数据库和重放数据库的哈希，从而重新计算数据库子分。

```text
原始正确轨迹 → 构造变异样本 → 清除原奖励
                                 ↓
                    官方环境重放 / 状态比较
                                 ↓
                      实际得分 vs 预期得分
```

### 8.2 五种离线用例

| 用例 | 修改内容 | 预期 DB 分 | 报告记录 |
| --- | --- | ---: | ---: |
| correct | 保留原始正确轨迹 | 1 | 1 |
| missing_action | 删除换货调用及其工具返回 | 0 | 0 |
| invalid_tool | 把换货调用改成不存在的工具并标记错误返回 | 0 | 0 |
| wrong_arguments | 只换第一件商品 | 0 | 0 |
| alternative_path | 交换两次独立商品查询的顺序 | 1 | 1 |

这五种用例全部达到预期结果。它们是人工变异测试样本，不是模型实际产生的五条失败或成功轨迹。

`canary_tau2.py` 的实现有几个细节值得理解：

- 使用 `deepcopy()` 构造独立样本，避免修改同一个原始对象导致测试相互污染。
- 查找工具调用时同时验证紧随其后的工具返回及 call ID，避免删除错误消息。
- 清除原来的 `reward_info`，防止误用旧评分。
- 错误参数用例使用非严格 replay，因为原工具返回不再与修改后的参数匹配；数据库仍由真实重放产生。其他用例采用严格 replay。
- 调用 `EvaluationType.ENV`，验证数据库终态评分，不额外调用 LLM 进行自然语言审查。

核心接口如下（对应固定上游版本，依赖完整 τ²-bench 环境）：

```python
from tau2.data_model.simulation import SimulationRun
from tau2.evaluator.evaluator import EvaluationType, evaluate_simulation

simulation = SimulationRun.model_validate({**sim, "reward_info": None})
result = evaluate_simulation(
    simulation=simulation,
    task=task,
    evaluation_type=EvaluationType.ENV,
    solo_mode=False,
    domain="retail",
    strict_replay=strict_replay,
)
db_reward = result.db_check.db_reward
```

复现命令（在 tau2-bench 目录，使用其虚拟环境）：

```powershell
python -m uv run --offline --no-sync python `
  ../LLM-Eval-Lab/scripts/canary_tau2.py `
  data/simulations/retail_smoke_v1/results.json
```

金丝雀脚本设置 `LITELLM_LOCAL_MODEL_COST_MAP=True`，避免导入时下载价格表。`--offline --no-sync` 控制 uv，不是系统级网络隔离；本脚本的评测类型只走环境重放，不需要收费模型评分。

### 8.3 五项全部通过说明了什么？

说明这个任务上的数据库评分器能接受正确终态及合法查询顺序变化，并拒绝缺少写入、无效工具和不完整换货等错误终态。

用三层数据复习「重放」这件事。任务带来初始数据库和参考写入，执行参考写入得到目标状态。原轨迹或变异轨迹在另一份独立的初始数据库上重放，得到实际状态。最后让环境评分器比较两份状态。只改 JSON 里的 `reward`，两份用于比较的数据库都不会改变。

不能说明身份验证、用户确认、沟通质量、权限、轨迹安全等所有规则都经过全面测试。如果一个 Agent 在没有明确确认时完成正确写入，只检查终态仍可能给满分。后续必须扩展策略检查，而不是将数据库得分当成全部行为质量。

## 9. 第九步：正式小样本实验

冒烟和离线验证通过后，固定三道 Retail 任务，每道三次。原计划的任务 2 涉及额外自然语言断言，为降低第一阶段配置和收费复杂度，本轮改选 0、1、6。三道题的 `reward_basis` 都列有 `DB` 和 `NL_ASSERTION`，但实际自然语言断言列表为空，因此没有额外的 Judge 调用。 [本轮 Agent 配置与奖励规则](https://github.com/IMaLLinn/LLM-Eval-Lab/blob/7fc5db2a48f03672d29860fde5117ec3ff925887/reports/agent_v1.md)

| 任务 | 考查能力 |
| --- | --- |
| 0 | 商品缺货时采用用户允许的替代方案，完成两件换货 |
| 1 | 当指定键盘不满足条件时，只更换温控器 |
| 6 | 用户修改原始需求后，最终只执行指定范围的换货 |

本轮选择任务是低成本工程验证，不是统计意义上的 Retail 代表性抽样。不能据此比较不同 Agent 的总体能力。

```powershell
# 收费命令；在固定 tau2-bench 环境、已有密钥及预算时运行。
python -m uv run --offline --no-sync tau2 run `
  --domain retail --agent-llm dashscope/qwen-flash-2025-07-28 `
  --user-llm dashscope/qwen-flash-2025-07-28 --task-ids 0 1 6 `
  --num-trials 3 --max-steps 30 --max-concurrency 1 --max-retries 0 `
  --timeout 180 --seed 42 --save-to retail_baseline_v1
```

Agent 和 User Simulator 温度均为 0，实际三轮试次 seed 为 670487、116739、26225。同一轮的三道题共用该轮 seed，每次模拟从独立的初始数据库开始。记录全局 seed 与试次 seed 是为了追踪调度条件，而不是承诺远程模型结果绝对可重复。

### 9.1 正式结果

| 任务 | 试次 1 | 试次 2 | 试次 3 |
| --- | ---: | ---: | ---: |
| 0 | 1 | 0 | 1 |
| 1 | 0 | 1 | 1 |
| 6 | 1 | 0 | 0 |

共有 5 次成功、4 次失败：

- pass@1 = 5/9 = 55.56%。
- pass@3 = 3/3 = 100%。
- pass^3 = 0/3 = 0%。
- 平均完整任务耗时 39.466 秒，中位数 39.573 秒，最长 51.003 秒。
- 56 次工具调用，0 次工具返回标记错误。
- 8 次以 `user_stop` 结束，1 次以 `max_steps` 结束。

这里出现了一个非常值得记住的结果：pass@3 达到 100%，但 pass^3 为 0%。每道题都至少有一次成功，也每道题都至少有一次失败。只报告 pass@3 会让模型显得非常可靠，而真实单次任务成功率只有 55.56%。

不过，只有三道题，不能将这个比例外推为 Qwen Flash 在整个 Retail 场景或现实客服中的真实成功率。

用原表还能算 Majority@3：任务 0 和 1 至少通过两次，任务 6 只有一次成功，所以是 `2/3 ≈ 66.67%`，作为本文按表复算的补充。若看不同的分母，`0/56` 描述工具返回的错误标记，`4/9` 描述完整任务失败，`0/3` 描述三次都过的题目数。一次没有任何写入的失败任务可能完全不增加工具错误计数。

### 9.2 用量和费用

| 角色 | 有用量记录的响应 | 输入 Token | 输出 Token | 框架估算（美元） |
| --- | ---: | ---: | ---: | ---: |
| Agent | 89 | 631,945 | 7,634 | 0.03465085 |
| User Simulator | 41 | 34,490 | 2,136 | 0.00257890 |
| 总计 | 130 | 666,435 | 9,770 | 0.03722975 |

本轮按报告中 2026-12-10 核对的百炼人民币单价（输入 0.15 元、输出 1.50 元/百万 Token）复算：

$$
C=(666435\times0.15+9770\times1.50)/10^6=0.11462025\text{ 元}
$$

这与 LiteLLM 的美元估计来自不同价表，不能简单换算后认为二者必须相等。报告记录本次在模型响应处临时累计用量监控成本，未触发授权的 1 元停止线；真实账单尚未核对。

## 10. 第十步：从四条真实失败轨迹理解 Agent 的问题

如果只统计得分，我们知道有四次失败，却不知道为什么。这正是下一阶段失败归因要解决的问题。

本周的报告已经记录了四条可用于后续诊断的真实轨迹。

### 案例 A：说要执行，却没有执行（Task 0，试次 2）

Agent 正确找到键盘和温控器替代款。用户确认后，Agent 回复将提交换货，但用户随即结束对话。轨迹只有四次查询调用，没有实际换货写入。

官方数据库分数 0。这里的失败不是工具报错，也不是完全不理解需求，而是没有将已经确认的计划变成真实动作。

诊断时应检查 Agent 是否发出了工具调用，用户模拟器是否过早结束，以及控制逻辑是否允许在业务目标未完成时结束。不能仅凭这条轨迹确定唯一根因。

### 案例 B：忽略条件性需求（Task 1，试次 1）

用户首次明确要求：如果缺少指定键盘，就只换温控器。Agent 却推荐无背光替代键盘，并把它加入换货方案。模拟用户后来确认这个方案，工具成功执行两件换货。

参考终态只包含温控器换货，实际写入多了一件商品，所以官方数据库分数 0。

这说明“能够正确调用工具”和“根据用户目标正确选择参数”是两种不同能力。这里还涉及用户模拟器接受了扩大范围的方案，因此不能简单将所有责任归因于 Agent。

### 案例 C：没有跟踪最新需求（Task 6，试次 2）

用户原先涉及水瓶和台灯，后来明确缩小为只换台灯。Agent 在总结时又加入水瓶，用户模拟器笼统确认，最终工具参数包含两件商品。

参考操作只换台灯，因此数据库分数 0。根本观察是最新需求没有正确反映在写入参数中，而不是工具本身有故障。后续可研究明确的任务状态表、变更记录、写入前一致性校验，但这些只是待验证改进方案，尚未实现或跑分。

### 案例 D：达到最大步数仍未完成（Task 6，试次 3）

Agent 起初查询了错误订单中的商品。用户纠正后，它找到了正确订单和商品，但一直没有执行换货，达到第 30 步上限。

官方 reward 为 0，`termination_reason=max_steps`，数据库子分缺失。不能把“没有数据库评分”写成“数据库明确不匹配”；正式 reward 已经表明该次任务未通过，但具体数据库评分没有执行或记录。

### 按证据复盘四条失败

| 试次 | 最后一个能确认的正确状态 | 最早可定位的偏差或缺失 | 用哪条记录核验 |
| --- | --- | --- | --- |
| 0 / 2 | 替代款已查到，用户确认了换货方案 | 确认后出现提交承诺，随后结束，缺少写入 | 只有 4 次查询，按轨迹查不到换货工具调用，DB 分为 0 |
| 1 / 1 | 用户已明确缺少指定键盘时只换温控器 | Agent 把替代键盘放进方案，模拟用户接受 | 对照最初条件、两件商品的写入参数和只含温控器的参考终态 |
| 6 / 2 | 用户已把需求缩到只换台灯 | 总结又加回水瓶，随后按扩大范围写入 | 对照最后一次明确要求与 `item_ids`、`new_item_ids` 的数量 |
| 6 / 3 | 用户纠正后，Agent 找到了正确商品 | 更早曾查错订单，纠正后仍一直缺少写入 | 对照订单纠正的轮次、最终未写入与 `max_steps`，数据库子分缺失 |

第一条和最后一条都没写入，能确认的结束机制不同。第一条要把用户停止前的承诺与工具记录对上，最后一条要查步数耗尽前的决策。第二、第三条都出现了模拟用户接受扩大方案，前者应找条件分支，后者应找后续需求覆盖旧状态的时点。要复核评分器，前三条可对照任务参考写入和实际写入，最后一条先看终止原因，不能补写一个不存在的 DB 判定。表中的偏差是从已记录轨迹定位出的现象，具体是模型、提示词还是调度造成，仍需要受控复跑。

### 这些失败怎么转成下一轮测试？

它们展示了计划到执行的脱节、条件需求理解、跨轮状态更新和任务结束控制等不同问题。56 次工具调用全部没有返回错误，却有四次任务失败，说明真正的评测对象是整个 Agent 系统，而不是工具调用接口是否通畅。

第五周可以利用这些已知失败轨迹提出假设，设计受控改进并在相同任务配置下复跑，观察改进是否减少对应错误。需要避免针对三道题硬编码；最终仍要在未用于调试的新任务上验证。

## 11. 第四周的工程结构与可复用思想

```text
LLM-Eval-Lab/
├── scripts/
│   ├── analyze.py          # 复用通用题级通过率统计
│   ├── parse_tau2.py       # 官方结果适配到统一 Schema
│   └── canary_tau2.py      # 官方数据库评分器离线变异测试
├── reports/
│   └── agent_v1.md         # 配置、实际指标、失败轨迹、成本、复现
└── runs/                   # 本地原始/派生结果，不提交 GitHub
```

这次没有把原来的评测项目重写为 Agent 框架，而是建立适配层。原有 `analyze.py` 的通用核心负责统计，新解析器负责数据转换，官方框架负责执行与评分。这样能够减少维护成本，也便于以后接入其他 Benchmark。

从第一周回看，最初的数据单位是一次模型请求。第三周建立了逻辑试次与物理 API 尝试的区别。第四周继续扩展：一次完整 Agent 试次内可能有很多模型请求和工具调用。不同层次应分别记录，不要混用成本、延迟和错误的分母。

```text
Run（实验批次）
└── Task（任务）
    └── Trial（一次完整任务执行）
        ├── LLM responses（Agent / User）
        ├── Tool calls（Read / Write）
        └── Reward + termination + trajectory
```

第四周的脚本与正式报告见固定提交 `7fc5db2`。本轮完成了 Retail 小样本的九次正式试次和五项数据库评分金丝雀。更大任务集、完整轨迹与策略诊断、跨模型对照和独立沟通断言仍待验证。

## 12. 面试复习：必须独立讲清楚的知识点

**Q1：Agent 与普通 LLM 的区别是什么？**\
Agent 可以根据上下文和环境状态选择工具、执行操作并持续交互，直到任务完成或达到停止条件。它的表现来自模型、工具、策略和控制程序的组合，而非单次生成。

**Q2：Tool Calling 是怎么工作的？**\
程序向模型提供工具定义，模型生成结构化的工具名及参数，执行器校验后真实执行，再把工具结果返回模型继续决策。模型文本承诺不代表操作完成。

**Q3：为什么工具调用成功率不能替代任务成功率？**\
工具可以正确执行错误的业务操作，也可能只有查询没有写入。实际实验 56 次工具调用无返回错误，但仍有 4/9 次完整任务失败。

**Q4：Outcome Evaluation 和 Trajectory Evaluation 有什么区别？**\
前者检查最终任务结果是否符合预期，后者检查过程中的决策、顺序、参数、规则遵守和错误恢复。终态正确不一定说明所有过程都合规。

**Q5：为什么不直接与参考工具调用路径比较？**\
合法替代路径可能不同但实现相同终态。应检查真正的任务目标和必要业务约束，而不是要求所有查询顺序完全一致。

**Q6：τ²-bench 在项目中起到什么作用？**\
它提供官方用户任务、模拟器、业务策略、工具、环境和评分器；项目通过适配器保留原始轨迹并复用自身统计方法，不需要重复实现官方系统。

**Q7：怎样验证官方评分器是否可靠？**\
使用成功的真实轨迹构造已知正反例，清除旧评分并调用官方环境重放。当前五项验证数据库终态评分的区分能力，但没有覆盖所有沟通或策略规则。

**Q8：为什么固定 User Simulator？**\
用户模拟器会影响任务交互和最终得分。比较模型时固定其模型、参数、任务及初始环境，才能减少非 Agent 因素造成的变化。但它仍可能偏离真实用户目标，应单独归因。

**Q9：为什么 Agent 成本比单轮问答更复杂？**\
一次任务包含多次模型调用，上下文随对话和工具返回增长。应统计完整任务延迟与 Agent/User 用量，并标明重试、币种和价表来源。

**Q10：pass@3=100%、pass^3=0% 能同时成立吗？**\
能。每道题都至少成功一次但都不是三次全部成功。本轮任务结果为 2/3、2/3、1/3，总单次成功率 5/9，说明多次机会下能成功并不等于稳定交付。

**Q11：如何开展 Agent 失败归因？**\
先保留真实轨迹，定位失败的直接证据和终止原因，再区分任务理解、状态跟踪、工具参数、写入缺失、模拟器偏差、环境或评分问题。通过受控复跑验证假设，不靠主观判断直接认定根因。

**Q12：能否用 3 道题的结果证明 Qwen Flash 的真实能力只有 55.56%？**\
不能。这是固定三道任务、九次试次、特定 Agent 与 User Simulator 配置下的工程验证结果，样本不足以代表整个 Retail 或现实业务。

**Q13：你如何把 Agent 评测接入原来的单轮项目？**\
新增解析器，将官方 `task_id` 和零起始 trial 转为统一核心 Schema，保留原始轨迹、奖励、时间、成本及元数据，复用通用题级统计函数；单轮特有的发布门和数据校验不直接套用。

## 13. 自测与四周复盘

问题一：Agent 完成了用户要求的数据库变更，却在用户确认前执行。若官方 DB 得分为 1，是否能够直接认为整个任务符合业务要求？

参考答案：不能。终态正确只证明数据库结果符合目标，未经确认的写入仍可能违反策略。应单独测试授权与轨迹约束，并区分官方奖励和自定义业务安全判断。

问题二：用户后来缩小换货范围，但 Agent 仍按初始范围成功执行。应归类为工具失败还是任务失败？

参考答案：工具本身可能执行成功，任务失败来自写入范围不符合用户目标。还需检查模拟用户是否错误地确认扩大方案，不能简单将责任全归给模型。

问题三：如果想验证评分器能识别漏掉换货操作，为什么不直接将 reward 改为 0？

参考答案：修改 reward 只测试解析器，无法测试官方评分逻辑。应该删除真实换货调用与返回、清除旧奖励，交由官方评分器重放后重新计算。

经过四周，项目的知识体系已经从一次 API 调用、自动评分、统计分析发展到多轮任务评测。真正需要长期掌握的是一套可以迁移到其他评测任务的思路：明确任务成功标准，保证执行证据完整，验证评分器，按统一口径统计，再依据真实证据作出判断。

### 项目证据与延伸阅读

- [Week 4 固定提交（7fc5db2）](https://github.com/IMaLLinn/LLM-Eval-Lab/tree/7fc5db2a48f03672d29860fde5117ec3ff925887)
- [Agent 正式实验报告](https://github.com/IMaLLinn/LLM-Eval-Lab/blob/7fc5db2a48f03672d29860fde5117ec3ff925887/reports/agent_v1.md)
- [parse_tau2.py](https://github.com/IMaLLinn/LLM-Eval-Lab/blob/7fc5db2a48f03672d29860fde5117ec3ff925887/scripts/parse_tau2.py)、[canary_tau2.py](https://github.com/IMaLLinn/LLM-Eval-Lab/blob/7fc5db2a48f03672d29860fde5117ec3ff925887/scripts/canary_tau2.py)
- [τ²-bench 固定上游提交](https://github.com/sierra-research/tau2-bench/tree/fc0055dc4e0a316c3f83133267fbd6faaa770992)、[Retail 任务集](https://github.com/sierra-research/tau2-bench/blob/fc0055dc4e0a316c3f83133267fbd6faaa770992/data/tau2/domains/retail/tasks.json)、[Retail 策略](https://github.com/sierra-research/tau2-bench/blob/fc0055dc4e0a316c3f83133267fbd6faaa770992/data/tau2/domains/retail/policy.md)

本文的真实实验数值来自单任务冒烟记录和正式实验报告。正式原始轨迹保存在本地，文章只引用了归因所需的案例事实和汇总数值。
