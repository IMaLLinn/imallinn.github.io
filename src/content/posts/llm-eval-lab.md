---
title: "LLM-Eval-Lab 01：从一次 API 调用到可复现的批量评测"
pubDate: 2026-11-19T20:00:00+08:00
slug: llm-eval-lab
draft: false
description: "从 JSONL 离线练习入手，复习模型请求、重试、延迟、Token 计费和可复现实验记录。"
displayTitle: "LLM-Eval-Lab 01 · 模型 API 与 Runner"
tags: ["Python", "大模型评测", "项目"]
categories: ["大模型评测"]
series: "LLM-Eval-Lab"
seriesOrder: 1
updatedDate: 2026-12-10
comment: true
featured: "vertical"
featuredOrder: 1
visualStyle: "terminal"
accent: "blue"
repoUrl: "https://github.com/IMaLLinn/LLM-Eval-Lab"
---

> Week 1｜模型接入、批量调用、异常处理、实验记录\
> 第一周完成于 2026-11-18；本文整理至 2026-12-10。\
> 项目：[LLM-Eval-Lab](https://github.com/IMaLLinn/LLM-Eval-Lab)

## 0. Runner 要解决什么问题？

假设一家企业准备把大模型接入技术客服系统。它有两个候选模型，想知道哪个回答得更准确、响应更快、使用成本更低。最简单的办法是在网页里分别问两个模型几个问题，但这很难成为可信的选型依据：每次输入可能不同，回答没有完整保存，耗时靠主观感受，也无法复跑。

先写一个能把模型调用记录完整的程序。每次运行都要能查到五件事：问了什么、调用了哪个模型、模型返回了什么、耗时和费用是多少、失败发生在哪里。

这一周的目标是让一次调用变成一次可以追踪的实验记录，再把这个过程扩展到一批题目。第一周不判断模型优劣；那是评分与统计阶段的工作。

```text
questions.jsonl
      ↓
callmodel.py
      ↓
模型 API → 原始回答、Token、耗时、错误
      ↓
results.jsonl
```

## 1. API 请求和响应

LLM 本身是远程运行的服务。本地 Python 程序并没有下载大模型，它通过 HTTP 请求把输入交给服务商，再接收模型生成的结果。

以项目最早使用的 Chat Completions 接口为例，请求体包含模型名和消息列表：

```python
payload = {
    "model": model_name,
    "messages": [
        {"role": "user", "content": prompt}
    ],
    "thinking": {"type": "disabled"},
    "max_tokens": 64,
}
```

`model` 决定调用哪个模型；`messages` 是输入上下文；`max_tokens` 限制生成长度。这里的 `thinking` 是当时 DeepSeek 接口的参数，并不是所有提供商都使用相同写法。关闭思考和较小的输出限制是早期简单题冒烟实验的配置，不等于模型在所有任务上的最佳设置。

实际请求需要把 Python 字典转换为 JSON，再编码成 UTF-8 字节：

```python
from urllib.request import Request, urlopen
import json

request = Request(
    "https://api.deepseek.com/chat/completions",
    data=json.dumps(payload).encode("utf-8"),
    headers={
        "Authorization": f"Bearer {api_key}",
        "Content-Type": "application/json",
    },
    method="POST",
)

with urlopen(request, timeout=30) as response:
    result = json.load(response)

answer = result["choices"][0]["message"]["content"]
usage = result.get("usage")
```

几个必须理解的细节：

- `json.dumps()` 把 Python 对象变为 JSON 字符串，`encode()` 再把字符串变为网络请求所需的字节。
- `Authorization` 是身份认证信息，API Key 不能提交到 GitHub，也不能写进公开日志。
- `json.load()` 从响应流读取 JSON；`json.loads()` 则从字符串或字节读取 JSON。
- `choices[0]` 是第一个生成结果，`usage` 是服务商报告的 Token 用量，不是回答正确性的指标。
- `timeout=30` 限制网络操作的等待；它不是整批实验的总时限，也不一定等同于严格的端到端硬截止。

HTTP 200 说明请求在 HTTP 层成功。拿到响应后，还要依次检查 JSON 能否解析、生成是否正常结束、文本是否完整，最后再判断答案。新版 runner 按下面的口径处理文本题。

| 返回情况 | Runner 记录 | 接下来查什么 |
| --- | --- | --- |
| `finish_reason="stop"`，回答为 `"324"` | `success` | 生成已完成，交给评分器与参考答案 `323` 比较 |
| `finish_reason="length"`，回答写到一半 | `incomplete` | 查输出上限与任务长度，保留原文、用量和结束原因 |
| `finish_reason="stop"`，但正文为空或只有空白 | `incomplete` | 查响应内容和服务商行为，记录 `empty_answer` |
| JSON 无法解析，或缺少 `choices[0]` | `failed` | 查响应结构，记录 `invalid_response` |

这里的 runner 面向单轮文本题。工具调用接口可能用 `tool_calls` 表示模型请求执行工具，第四篇会讲执行器接下来要做什么。 [DeepSeek Chat Completions 响应字段](https://api-docs.deepseek.com/api/create-chat-completion/)

## 2. 第二步：把一次调用封装成函数

最初只需要实现 `askmodel(prompt)`。函数接收题目文本，返回回答和用量：

```python
def askmodel(prompt):
    # 构造请求、发送请求、解析响应
    ...
    return answer, usage
```

为什么不直接把所有代码写在文件顶层？因为调用模型是一个会被重复使用的操作。如果把网络请求封装好，外层只需要管理题目、试次和结果文件，不必反复编写 HTTP 逻辑。

这里形成了最早的职责分离：`askmodel()` 管理一次模型请求，外层负责整个评测实验。这也是后续加入多模型、重试和并发时仍能保留的结构。

## 3. 第三步：从一道题变成 JSONL 题库

第一周的真实题库只有三道冒烟题，例如：

```jsonl
{"id": 1, "prompt": "17 × 19 等于多少？只输出数字。", "expected": "323"}
{"id": 2, "prompt": "12 × 12 等于多少？只输出数字。", "expected": "144"}
{"id": 3, "prompt": "中国的首都是哪里？只输出城市名。", "expected": "北京"}
```

JSON Lines 要求文件使用 UTF-8 编码，每行放一个有效的 JSON 值，用换行分隔。对象、数组、数字、字符串和 `null` 都是有效值，空行不符合格式规范。本项目进一步约定每行必须是一个对象，带有 `id`、`prompt` 和 `expected` 等字段。按记录分行后，程序可以逐行解析或追加，也能把坏记录定位到具体行。 [JSON Lines 格式规范](https://jsonlines.org/)

```python
with open("questions.jsonl", "r", encoding="utf-8") as file:
    for line in file:
        if not line.strip():
            continue
        question = json.loads(line)
        answer, usage = askmodel(question["prompt"])
        # 保存结果
```

为什么这里需要 `id`？同一道题将来会交给不同模型，也会重复多次生成。题目 ID 是把题库、原始回答、评分记录和两个模型的结果关联起来的基础。不能仅依赖文件中的行号，因为结果可能被过滤、合并或重新排序。

还要区分 `prompt` 和 `expected`：前者发给被测模型，后者留给评分器。如果把参考答案也放进被测模型输入，就等于泄漏了答案。

**面试需要知道：** JSONL 适合流式处理和增量记录，但它本身不提供事务、唯一键或并发写入保护。一个进程集中写入、校验每行以及明确记录主键，仍然是必要的。

读取报错时先定位行号，检查该行是否因为异常退出只写了一半，或者文件被写成了整个 JSON 数组。数据能读出来但统计对不上时，再按主键查重复和缺失。举例说，结果写了三行也可能是试次 `[1, 2, 2]`。行数正确，试次 3 依然缺失。

上面的 `if not line.strip()` 是这个读取示例接受空行的做法。正式校验仍可以拒绝空行。另一种容易混淆的情况是整个文件只有一行 `[ {...}, {...} ]`。它是一个数组值，语法上可以解析，但不符合项目「每行一道题、能用 `question["prompt"]` 取字段」的记录结构。

### 先做一次离线练习

下面用固定答案跑两轮，演示 JSONL 和运行编号。第二道题故意给错，用它核对原始记录是否如实保存。这个练习自定义的 `question` 和 `reference` 分别对应项目历史版的 `prompt` 和 `expected`。

先在终端输入 `python --version`。找不到时试试 `python3 --version`。两个命令都没找到，就先安装 Python 3，再重新打开终端。后面用能显示版本号的那个命令。把所有文件放在同一个空文件夹里。[Python 下载页](https://www.python.org/downloads/)

#### 一行放一道题

新建 UTF-8 文本文件 `questions.jsonl`，保存下面两行。JSONL 每行各是一份 JSON，所以这里有两道题。

```json
{"id":"q1","question":"1 + 1 等于几？","reference":"2"}
{"id":"q2","question":"2 + 2 等于几？","reference":"4"}
```

#### 连跑两轮，给每轮单独建文件

创建 `batch.py`。用固定的回答填结果；命令行参数是本次的 `run_id`，也就是给这一轮起的编号。

```python
import json
import sys
from pathlib import Path

run_id = sys.argv[1]
answers = {"q1": "2", "q2": "5"}
lines = Path("questions.jsonl").read_text(encoding="utf-8").splitlines()
questions = [json.loads(line) for line in lines if line.strip()]

with Path(f"result-{run_id}.jsonl").open("x", encoding="utf-8") as out:
    for question in questions:
        row = {**question, "run_id": run_id, "answer": answers[question["id"]]}
        out.write(json.dumps(row, ensure_ascii=False) + "\n")

print(f"写入 {len(questions)} 条")
```

先运行 `python batch.py a`，再运行 `python batch.py b`。两次都会写入 2 条，目录内同时存在 `result-a.jsonl` 和 `result-b.jsonl`。打开两个文件，核对 `q2` 的参考答案都是 `4`，固定回答却是 `5`。到这里，你已经有两份可对照的原始记录，人工也能指出哪题答错了。

再对着同一个编号运行 `python batch.py a`，应出现 `FileExistsError`，原结果仍会保留。这里的 `x` 模式只允许创建新文件。若一开始报找不到 `questions.jsonl`，先把终端切到保存两个文件的目录。JSON 的格式可对照 [Python 标准库文档](https://docs.python.org/3/library/json.html)。

#### 对照真实输入和脚本

1. 打开原仓库的 [`questions.jsonl`](https://github.com/IMaLLinn/LLM-Eval-Lab/blob/e4a8c088f73ac76cd17038d078c6684b018c53d1/questions.jsonl)。这一版有三道题，字段叫 `id`、`prompt`、`expected`。拿第一道题找到相同编号的 [`results.jsonl`](https://github.com/IMaLLinn/LLM-Eval-Lab/blob/e4a8c088f73ac76cd17038d078c6684b018c53d1/results.jsonl) 记录，对照题目、参考答案和模型回答。归档样例是早期结果，字段比当前脚本少。
2. 下载仓库后，在 `callmodel.py` 所在目录执行 `python callmodel.py --help`。应看到 `--model` 和 `--price-period` 两个选项。这一步只查看说明，不输入密钥。原仓库的 `.python-version` 记录了 Python 3.12.10，可先用 `python --version` 对照。

3. 要复现真实历史请求，在对应版本目录里选择帮助中列出的模型，并手动传入适用的计价时段。旧脚本用 `getpass()` 读密钥。结果文件形如 `<模型名>results_<run_id>.jsonl`，打开后按题号依次核对 `status`、回答、耗时和 Token 用量。没有自己的 API 凭据或余额时，可以直接用第 1 步的公开归档练习核对。

## 4. 异常处理与重试

只要开始批量调用，就会遇到网络错误。假设已经完成 300 条回答，第 301 条遇到 HTTP 429，如果整个程序因此退出，前面的实验就可能难以恢复。

但也不能见到错误就无限重试。需要先理解错误类型：

| 错误示例 | 常见原因 | 处理思路 |
| --- | --- | --- |
| 400 | 请求参数不合规等；具体原因以返回体为准 | 先诊断，不盲目重试 |
| 401 | 凭据无效或缺失 | 修复认证 |
| 403 | 访问被拒绝 | 检查权限或策略，不能简单推断认证一定成功 |
| 429 | 限流或额度问题 | 判断是否可恢复；遵循 Retry-After（若有） |
| 500 / 502 / 503 / 504 | 服务端异常、网关或超时 | 有限次重试 |
| 网络超时 | 请求未得到及时响应 | 记录并按策略重试，注意可能已计费 |

第一周版本选择最多三次尝试，对特定 HTTP 错误和网络错误进行固定两秒等待。它还不是指数退避版本。

```python
from urllib.error import HTTPError, URLError
import time

for attempt in range(3):
    try:
        with urlopen(request, timeout=30) as response:
            result = json.load(response)
        return result["choices"][0]["message"]["content"], result.get("usage")
    except HTTPError as e:
        if e.code not in (408, 429, 500, 502, 503, 504):
            raise
        if attempt == 2:
            raise
    except (URLError, TimeoutError):
        if attempt == 2:
            raise
    time.sleep(2)
```

这是内层异常处理。外层还有一层：如果三次尝试最终都失败，就把失败保存下来，继续下一道题。

```python
try:
    answer, usage = askmodel(question["prompt"])
    status = "success"
    error = None
except (HTTPError, URLError, TimeoutError) as e:
    answer = None
    usage = None
    status = "failed"
    error = str(e)
```

两层处理各有用途：内层尝试挽回当前请求，外层保证单题失败不会终止整个实验。失败样本不能直接删除，因为它们是服务可靠性的证据。错误日志公开前也应检查是否包含敏感信息。

### 固定等待与指数退避的区别

第三周的新版 runner 改为 `sleep(2 ** number)`，并记录每一次尝试。在尝试序号从 1 开始且最多三次的情况下，两次重试前分别等待 2 秒和 4 秒。这才是本项目后续实际使用的指数退避。

更成熟的系统还会考虑随机抖动（jitter）、全局并发限流、服务端指定的重试时间，以及请求是否具有副作用。对于文本生成，重试仍可能产生额外费用或不同输出；对于 Agent 的写入操作，盲目重试还可能造成重复修改，因此不能直接照搬。

最多尝试三次，就是 **一次首发加最多两次重试**。HTTP 400 先查参数或账户错误。本项目新版对配置允许的 HTTP 或网络错误自动重试，收到 `length` 或空回答时会记录 `incomplete`，直接保留该次生成结果。充值或修改配置后的人工补跑要保留首跑记录和补跑条件。

拿一道题的第 2 次采样举例。首次请求 0.8 秒后超时，等待 2 秒，第二次耗时 1.2 秒并成功。题级统计只读取一条 `trial=2` 的逻辑记录，`attempts` 列表里留下两次尝试。最终状态为 `success`，完整逻辑延迟约 4 秒，两个尝试耗时约为 0.8 秒和 1.2 秒。这样可以同时回答「用户最后拿到结果了吗」和「为了拿到结果，系统试了几次」。

## 5. 第五步：记录延迟、Token 和成本

### 5.1 为什么用 `perf_counter()`？

```python
start = time.perf_counter()
answer, usage = askmodel(prompt)
latency = time.perf_counter() - start
```

`perf_counter()` 用于测量经过的时间，适合计算请求耗时；`datetime.now()` 更适合记录实验发生的日期和时间。前者不应作为墙上时钟时间保存。

这里计时包围整个调用函数，所以包含内部重试和等待。后续需要额外区分每次物理尝试的耗时和一次逻辑请求的总耗时。对于非流式请求，本项目记录的不是首 Token 时间（TTFT），也不是每秒输出 Token 数（TPS）。它是完整请求的经过时间。

### 5.2 Token 不是字符数

Token 是模型分词后的处理单位。中文字符、英文单词、数字和代码符号的 Token 数没有固定的一一对应关系。

常见用量字段有：`prompt_tokens`（输入）、`completion_tokens`（输出）以及提供商支持的缓存命中、未命中等细分字段。不要把字符数直接当成准确的计费用量。

### 5.3 成本如何计算？

假设某模型以人民币每百万 Token 计价，输入单价为 1 元，输出单价为 4 元。一次调用使用 2,000 个输入 Token 和 500 个输出 Token，则估价为：

$$
C=\frac{2000\times1+500\times4}{10^6}=0.004\text{ 元}
$$

若提供商区分缓存命中和未命中，则应分别乘以对应价格。第一周代码已经有按模型、时段以及缓存类型区分的价格字典；不要把历史价格复制成今天的报价。

```python
cost = (
    hit * hit_price
    + miss * miss_price
    + output_tokens * output_price
) / 1_000_000
```

成本字段为什么可能是 `None`？因为网络失败时可能没有用量记录，不代表服务商没有计费。如果直接把缺失用量填成 0，会人为降低评测的平均成本。

复习时可以用一笔带缓存的账手算。假设输入 2,000 Token，其中命中缓存 1,500，未命中 500，输出 500。三档教学单价分别是 0.2、1、4 元/百万 Token，那么输入费用是 `(1500 × 0.2 + 500 × 1) / 1000000 = 0.0008` 元，输出费用是 `500 × 4 / 1000000 = 0.002` 元，合计 0.0028 元。如果这次成功之前还有一次超时且费用未知，0.0028 元就是本次逻辑请求的已知成本小计，完整费用仍记为未知。

## 6. 第六步：给实验加上身份和元数据

第一周不再只保存 `answer`，还保存一条完整记录。以下是简化示例，不是某次真实实验的完整输出：

```json
{
  "id": 1,
  "prompt": "17 × 19 等于多少？只输出数字。",
  "expected": "323",
  "model": "deepseek-flash",
  "runtime": "2026-11-18T12:00:00+00:00",
  "run_id": "a1b2c3d4",
  "answer": "323",
  "status": "success",
  "error": null,
  "latency": 0.8,
  "usage": null,
  "cost": null
}
```

`run_id` 由 UUID 生成，用来区分不同运行批次；UTC 时间便于跨机器、跨时区核对。第一周用 `uuid.uuid4().hex[:8]` 作为简短批次 ID，足够当时的小型实验，但短 ID 不是数学上绝对唯一的标识。

```python
run_id = uuid.uuid4().hex[:8]
filename = f"{model_name}results_{run_id}.jsonl"

with open(filename, "x", encoding="utf-8") as output:
    output.write(json.dumps(record, ensure_ascii=False) + "\n")
```

`x` 模式在文件已经存在时拒绝覆盖。`ensure_ascii=False` 让中文原样保存在文件里，便于检查。早期版本使用 `getpass()` 在运行时读取密钥，后续改成按提供商读取本地密钥文件并由 `.gitignore` 排除。对公开博客而言，密钥只应以占位符展示。

## 7. 第七步：用同一个程序评测不同模型

如果每个模型都写一个脚本，就需要维护两份重试、日志和统计代码。一旦参数不同，比较还可能失去公平性。

第一周用 `argparse` 让模型成为命令行参数：

```python
parser.add_argument("--model", choices=["deepseek-flash", "deepseek-v4-pro"])
parser.add_argument("--price-period", choices=["peak", "offpeak"])
```

历史版本没有把两个参数声明为必填，因此不能认为它已经做了完整参数校验。复现历史版本需明确传入两项；下面是当时的命令结构，价格时段必须与实际计费条件匹配。

```powershell
python callmodel.py --model deepseek-flash --price-period offpeak
python callmodel.py --model deepseek-v4-pro --price-period offpeak
```

这些命令会产生 API 费用。模型名和计价规则可能随时间变化，复跑前需要验证，不应机械使用历史配置。

### 为什么相同题库还不够？

公平比较还需要控制温度、top_p、输出上限、提示词版本、工具权限、模型快照等因素。即使请求同名模型，提供商也可能更新服务端版本，因此要保存返回的模型名和时间，并如实注明不可见的内部版本。

第一周验证了双模型接入并保留原始记录。到了第三周，runner 才把采样参数、题库指纹、版本以及逐次尝试都纳入正式对照。

先用以下命令确认当前脚本的参数入口。命令在 LLM-Eval-Lab 仓库根目录运行，只打印帮助，不发起 API 调用。

```powershell
python scripts/callmodel.py --help
```

如果手边已有一份结果文件，可以用 Python 标准库离线读第一条记录。把路径换成自己的 JSONL 文件。

```powershell
python -c "import json,sys; from pathlib import Path; row=json.loads(Path(sys.argv[1]).read_text(encoding='utf-8').splitlines()[0]); print({key: row.get(key) for key in ('id','trial','model','status','latency','latency_ms','cost')}); print(row.get('attempts'))" runs/your-results.jsonl
```

预期先看到题号、模型、状态等字段，再看到尝试日志。旧文件里的 `trial`、`latency_ms` 或 `attempts` 可能显示为 `None`。这段命令用来认识字段，复核整批结果时要按版本校验每条记录。若旧文件只保存了秒级 `latency`，画延迟图前先统一到一种单位。

## 8. 第一周到第三周，runner 是怎样演变的？

| 初版（11 月 18 日） | 后续实现 | 修改原因 |
| --- | --- | --- |
| 固定 DeepSeek endpoint | 按 provider 选择 DeepSeek / 百炼 | 复用一套请求与日志逻辑 |
| 三道题顺序执行 | 冻结开发集、重复试次、线程池 | 支撑正式可复现实验 |
| 固定两秒等待 | 指数退避、逐次 attempts 记录 | 区分一次任务和多次网络尝试 |
| 读取回答内容 | 检查 finish_reason、空回答 | 避免截断或空结果被视为成功 |
| 最终一次用量 | 保存每次尝试费用 | 防止重试费用被漏计 |
| 仅 run_id | 题库哈希、版本、模型、试次、配置 | 防止混合不同实验条件 |
| 无预算预检 | 保守估算及 `--budget-cny` | 控制批量评测开支 |

新版 `ThreadPoolExecutor` 适合大量 I/O 等待的网络任务，不等于让单个模型推理更快。当前实现集中在主线程写 JSONL，减少多个线程同时写文件的冲突；`pool.map()` 保持输入顺序，因此慢任务也可能阻塞后续已完成结果的写出。

需要注意，预算预检只是根据当前价表和保守 Token 估量得到的成本估算，不能冒充服务商提供的硬消费上限。费用的最终依据仍是账单。

## 9. 面试复习：必须能独立回答的问题

**Q1：为什么要自己写 runner，而不是直接在网页上测试？**\
因为 runner 能固定输入和参数，自动保存回答、用量、延迟、失败记录及实验 ID，并支持批量复跑；网页体验测试很难建立同样完整的证据。

**Q2：为什么重试需要内外两层异常处理？**\
内层挽回单次逻辑请求，外层在最终失败时记录并继续下一题，防止整批实验因局部故障中断。

**Q3：HTTP 200 就表示模型成功了吗？**\
不一定。还要检查响应结构、完成原因、空回答，最后由评分器判断任务是否正确完成。

**Q4：怎样测量延迟与成本？**\
用单调计时器测量完整请求耗时；根据实际输入、输出、缓存用量乘对应价格，并累计所有尝试。缺失用量不能当成零。

**Q5：为什么需要 run_id、题目 ID 和 trial？**\
run_id 标记实验批次，题目 ID 用于跨模型匹配，trial 区分同一道题的重复采样。后续通常用 `(run_id, model, id, trial)` 标识一条逻辑记录。

**Q6：怎样让两个模型公平比较？**\
使用相同冻结题库、任务要求和可比的生成配置，固定评分标准与统计口径，记录提供商、模型快照和异常；不能只保证模型回答了同样的问题。

**Q7：并发数越大越好吗？**\
不是。并发会影响吞吐量、限流、尾部延迟和服务负载，应控制并发并明确测试条件。

## 10. 自测与复盘

不看源码尝试回答：如果一次调用先超时，第二次成功，应该保存几条逻辑试次、几次物理尝试？如果第一条失败没有用量记录，平均逻辑请求成本能否直接算出准确值？

参考答案：一条逻辑试次，两次尝试；如果第一次费用未知，只有已知成本部分可以累计，完整平均成本应标记未知，除非取得可信的零费用或账单证据。

第一周结束时，两种 DeepSeek 模型各有三条成功调用记录，完成的是接入验证，不是模型能力排名。此时已经有原始回答，却还没有通用自动评分器。下一周要解决的就是：怎样让程序知道回答到底对不对？

### 项目证据与延伸阅读

- [Week 1 历史提交（56e8da3）](https://github.com/IMaLLinn/LLM-Eval-Lab/tree/56e8da37364cc72d49fecca75ccd75143c1523eb)
- [第一周 callmodel.py](https://github.com/IMaLLinn/LLM-Eval-Lab/blob/56e8da37364cc72d49fecca75ccd75143c1523eb/callmodel.py)
- [截至 12 月 10 日的 runner](https://github.com/IMaLLinn/LLM-Eval-Lab/blob/7fc5db2a48f03672d29860fde5117ec3ff925887/scripts/callmodel.py)
- [Python urllib.request 文档](https://docs.python.org/3/library/urllib.request.html)、[json 文档](https://docs.python.org/3/library/json.html)、[time 文档](https://docs.python.org/3/library/time.html)

文中的命令分为历史演示和离线检查。要复现历史行为，先切换到对应的固定提交，再核对文件路径、模型参数和当时的实验口径。
