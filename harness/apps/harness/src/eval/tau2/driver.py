"""τ² 那一側：跑 τ² 的 orchestrator、環境與判分，agent 的每一步向父行程（`eval:tau2`）要。

協定是 stdio 上一行一個 JSON，形狀定義在 `protocol.ts`。只用標準庫與 τ²；τ² 的判分程式不改。
判分一步一橋：nexus 每發一次工具呼叫就回一則帶 `tool_calls` 的 AssistantMessage，τ² 在自己的環境上執行，
所以終態重放看到的就是實際執行過的呼叫。

用法：`python driver.py <τ² repo 的 src 目錄>`
"""

import json
import os
import sys

if len(sys.argv) != 2:
    sys.exit("用法：driver.py <tau2 src 目錄>")
sys.path.insert(0, os.path.abspath(sys.argv[1]))

# 協定走原本的 stdout；τ² 與 litellm 的印出一律改道 stderr，免得混進協定。
_PROTOCOL = os.fdopen(os.dup(1), "w", encoding="utf-8")
os.dup2(2, 1)
sys.stdout = sys.stderr

from loguru import logger  # noqa: E402

logger.remove()
logger.add(sys.stderr, level=os.environ.get("TAU2_LOG_LEVEL", "WARNING"))

from tau2.agent.base_agent import HalfDuplexAgent  # noqa: E402
from tau2.data_model.message import (  # noqa: E402
    AssistantMessage,
    MultiToolMessage,
    ToolCall,
    ToolMessage,
    UserMessage,
)
from tau2.data_model.semantic_communication import (  # noqa: E402
    CommunicateScorer,
    CommunicateScoring,
)
from tau2.domains.airline.environment import (  # noqa: E402
    get_environment,
    get_tasks,
    get_tasks_split,
)
from tau2.orchestrator.orchestrator import Orchestrator  # noqa: E402
from tau2.runner.simulation import run_simulation  # noqa: E402
from tau2.user.user_simulator import UserSimulator  # noqa: E402
from tau2.user.user_simulator_base import STOP  # noqa: E402

# 模擬使用者講繁中是這裡的產品決定；τ² 內建的中文包是簡體與中國大陸人設，不用。
LANGUAGE_CLAUSE = (
    "\n\n<language>\n"
    "You speak Traditional Chinese as used in Taiwan (zh-TW). Write every message in Traditional "
    "Chinese characters. Keep user ids, reservation ids, flight numbers, airport codes, dates, "
    "names and other identifiers exactly as they appear in your scenario. Keep the control tokens "
    "such as ###STOP### unchanged.\n"
    "</language>"
)


def send(message):
    _PROTOCOL.write(json.dumps(message, ensure_ascii=False) + "\n")
    _PROTOCOL.flush()


def receive():
    line = sys.stdin.readline()
    if not line:
        sys.exit(0)
    return json.loads(line)


class BridgeAgent(HalfDuplexAgent):
    """把 τ² 的每一次「換 agent 說話」轉成父行程的一步。"""

    def __init__(self, tools, domain_policy):
        super().__init__(tools=tools, domain_policy=domain_policy)
        self.call_count = 0

    def get_init_state(self, message_history=None):
        return {}

    def generate_next_message(self, message, state):
        if isinstance(message, UserMessage):
            send({"type": "user", "content": message.content or ""})
        else:
            results = (
                message.tool_messages
                if isinstance(message, MultiToolMessage)
                else [message]
            )
            for result in results:
                assert isinstance(result, ToolMessage)
                send(
                    {
                        "type": "tool_result",
                        "id": result.id,
                        "content": result.content or "",
                        "error": bool(result.error),
                    }
                )
        step = receive()
        if step["cmd"] == "tool_call":
            self.call_count += 1
            call = ToolCall(
                id=f"nexus_{self.call_count}",
                name=step["name"],
                arguments=step["arguments"],
                requestor="assistant",
            )
            return AssistantMessage(role="assistant", tool_calls=[call]), state
        if step["cmd"] == "reply":
            return AssistantMessage(role="assistant", content=step["content"]), state
        raise RuntimeError(f"agent 回合收到看不懂的指令：{step['cmd']}")


class ScriptedUser(UserSimulator):
    """照稿講話的使用者：離線測試用，不打任何端點。"""

    def __init__(self, lines, **kwargs):
        super().__init__(**kwargs)
        self.lines = list(lines)

    def _generate_next_message(self, message, state):
        content = self.lines.pop(0) if self.lines else STOP
        return UserMessage(role="user", content=content)


class TaiwanUser(UserSimulator):
    @property
    def system_prompt(self):
        return super().system_prompt + LANGUAGE_CLAUSE


def describe():
    environment = get_environment()
    tools = [tool.openai_schema["function"] for tool in environment.get_tools()]
    splits = get_tasks_split()
    send(
        {
            "type": "domain",
            "tools": [
                {
                    "name": tool["name"],
                    "description": tool.get("description", ""),
                    "parameters": tool["parameters"],
                }
                for tool in tools
            ],
            "policy": environment.get_policy(),
            "splits": {"train": splits["train"], "test": splits["test"]},
        }
    )


def make_user(spec, task):
    instructions = str(task.user_scenario)
    if "script" in spec:
        return ScriptedUser(spec["script"], llm="scripted", instructions=instructions)
    args = {"api_base": spec["apiBase"], "temperature": spec.get("temperature", 0.0)}
    return TaiwanUser(
        llm=f"openai/{spec['model']}", llm_args=args, instructions=instructions
    )


def run(command):
    task = {item.id: item for item in get_tasks()}[command["taskId"]]
    environment = get_environment()
    agent = BridgeAgent(environment.get_tools(), environment.get_policy())
    orchestrator = Orchestrator(
        domain="airline",
        agent=agent,
        user=make_user(command["user"], task),
        environment=environment,
        task=task,
        max_steps=command["maxSteps"],
        seed=command["seed"],
    )
    # communicate_info 用 τ² 原本的子字串比對：預設的語意評審要另打 OpenAI 的模型。
    result = run_simulation(
        orchestrator,
        communicate_scoring=CommunicateScoring(scorer=CommunicateScorer.SUBSTRING),
    )
    reward = result.reward_info
    send(
        {
            "type": "end",
            "taskId": command["taskId"],
            "terminationReason": result.termination_reason.value,
            "reward": reward.reward if reward else 0.0,
            "dbMatch": None if not reward or not reward.db_check else reward.db_check.db_match,
            "messages": [
                {
                    "role": message.role,
                    "content": getattr(message, "content", None),
                    "toolCalls": [
                        {"name": call.name, "arguments": call.arguments}
                        for call in (getattr(message, "tool_calls", None) or [])
                    ],
                    "error": bool(getattr(message, "error", False)),
                }
                for message in result.messages
            ],
        }
    )


def main():
    while True:
        command = receive()
        try:
            if command["cmd"] == "describe":
                describe()
            elif command["cmd"] == "run":
                run(command)
            else:
                raise ValueError(f"看不懂的指令：{command['cmd']}")
        except SystemExit:
            raise
        except BaseException as error:  # 一題掛掉不該讓整輪跟著死，回報給父行程
            logger.exception("tau2 driver error")
            send({"type": "error", "message": f"{type(error).__name__}: {error}"})


main()
