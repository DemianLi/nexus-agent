import copy
import importlib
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
from tau2.orchestrator.orchestrator import Orchestrator  # noqa: E402
from tau2.runner.build import (  # noqa: E402
    _derive_read_log_allowlist,
    user_tools_for_task,
)
from tau2.runner.simulation import run_simulation  # noqa: E402
from tau2.user.user_simulator import UserSimulator  # noqa: E402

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


class Aborted(Exception):
    pass


class BridgeAgent(HalfDuplexAgent):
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
        if step["cmd"] == "abort":
            raise Aborted("父行程放棄這一題")
        raise RuntimeError(f"agent 回合收到看不懂的指令：{step['cmd']}")


class TaiwanUser(UserSimulator):
    @property
    def system_prompt(self):
        return super().system_prompt + LANGUAGE_CLAUSE


def domain_module(name):
    return importlib.import_module(f"tau2.domains.{name}.environment")


def environment_kwargs(command, task):
    """對話用的環境和重播評分用的環境吃同一組參數，照 τ² runner/build.py 的 _build_env_kwargs。"""
    kwargs = dict(command["envKwargs"])
    if command["domain"] == "banking_knowledge":
        kwargs["task"] = task
        kwargs["read_log_allowlist"] = _derive_read_log_allowlist(task)
    return kwargs


def describe(command):
    module = domain_module(command["domain"])
    environment = module.get_environment(**command["envKwargs"])
    tools = [tool.openai_schema["function"] for tool in environment.get_tools()]
    kinds = environment.tools
    if command["domain"] == "airline":
        split = module.get_tasks_split()
        splits = {"train": split["train"], "test": split["test"]}
    else:
        splits = {"all": [task.id for task in module.get_tasks()]}
    send(
        {
            "type": "domain",
            "tools": [
                {
                    "name": tool["name"],
                    "description": tool.get("description", ""),
                    "parameters": tool["parameters"],
                    "type": kinds.tool_type(tool["name"]).value,
                }
                for tool in tools
            ],
            "policy": environment.get_policy(),
            "splits": splits,
        }
    )


def make_user(spec, task, tools):
    instructions = str(task.user_scenario)
    args = {"api_base": spec["apiBase"], "temperature": spec.get("temperature", 0.0)}
    return TaiwanUser(
        llm=f"openai/{spec['model']}",
        llm_args=args,
        instructions=instructions,
        tools=tools,
    )


def run(command):
    module = domain_module(command["domain"])
    task = {item.id: item for item in module.get_tasks()}[command["taskId"]]
    env_kwargs = environment_kwargs(command, task)
    environment = module.get_environment(**copy.deepcopy(env_kwargs))
    agent = BridgeAgent(environment.get_tools(), environment.get_policy())
    orchestrator = Orchestrator(
        domain=command["domain"],
        agent=agent,
        user=make_user(
            command["user"], task, user_tools_for_task(environment, task)
        ),
        environment=environment,
        task=task,
        max_steps=command["maxSteps"],
        seed=command["seed"],
    )
    # communicate_info 用 τ² 原本的子字串比對：預設的語意評審要另打 OpenAI 的模型。
    result = run_simulation(
        orchestrator,
        env_kwargs=env_kwargs,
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
                describe(command)
            elif command["cmd"] == "run":
                run(command)
            else:
                raise ValueError(f"看不懂的指令：{command['cmd']}")
        except SystemExit:
            raise
        except Aborted as error:
            send({"type": "error", "message": str(error)})
        except BaseException as error:
            logger.exception("tau2 driver error")
            send({"type": "error", "message": f"{type(error).__name__}: {error}"})


main()
