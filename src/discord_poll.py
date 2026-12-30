#!/usr/bin/env python3
"""Poll Discord and print messages that should wake Muse.

The poller never posts. It advances a durable per-channel cursor, classifies
new human messages, and prints one JSON object when at least one trigger is
found. A Muse hook can therefore stay silent for routine traffic and wake a
worker only when there is something to answer or report.
"""

from __future__ import annotations

import json
import os
import sys
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

sys.path.insert(0, str(Path(__file__).resolve().parent))

from discord_api import (  # noqa: E402
    DiscordApiError,
    DiscordClient,
    DiscordRateLimitError,
    require_snowflake,
)

DEFAULT_STATE_DIR = Path.home() / "hooks/state/discord-bot"
TEXT_CHANNEL_TYPES = {0, 5}
MESSAGE_TYPES = {0, 19}


@dataclass(frozen=True)
class Config:
    bot_user_id: str
    guild_ids: tuple[str, ...]
    owner_user_ids: frozenset[str] = frozenset()
    trigger_channel_ids: frozenset[str] = frozenset()
    excluded_channel_ids: frozenset[str] = frozenset()
    trigger_words: tuple[str, ...] = ("Muse",)
    enable_direct_messages: bool = True
    max_pages_per_channel: int = 10

    @classmethod
    def from_dict(cls, raw: dict[str, Any]) -> "Config":
        def snowflakes(name: str, required: bool = False) -> tuple[str, ...]:
            value = raw.get(name, [])
            if not isinstance(value, list) or (required and not value):
                raise ValueError(f"{name} must be a non-empty list" if required else f"{name} must be a list")
            return tuple(require_snowflake(str(item), name) for item in value)

        trigger_words = raw.get("trigger_words", ["Muse"])
        if not isinstance(trigger_words, list) or not all(
            isinstance(word, str) and word.strip() for word in trigger_words
        ):
            raise ValueError("trigger_words must be a list of non-empty strings")

        max_pages = int(raw.get("max_pages_per_channel", 10))
        if not 1 <= max_pages <= 50:
            raise ValueError("max_pages_per_channel must be between 1 and 50")

        return cls(
            bot_user_id=require_snowflake(str(raw.get("bot_user_id", "")), "bot user id"),
            guild_ids=snowflakes("guild_ids", required=True),
            owner_user_ids=frozenset(snowflakes("owner_user_ids")),
            trigger_channel_ids=frozenset(snowflakes("trigger_channel_ids")),
            excluded_channel_ids=frozenset(snowflakes("excluded_channel_ids")),
            trigger_words=tuple(word.strip() for word in trigger_words),
            enable_direct_messages=bool(raw.get("enable_direct_messages", True)),
            max_pages_per_channel=max_pages,
        )

    @classmethod
    def load(cls, path: Path) -> "Config":
        return cls.from_dict(json.loads(path.read_text(encoding="utf-8")))


@dataclass
class PollResult:
    triggers: list[dict[str, Any]] = field(default_factory=list)
    errors: list[dict[str, Any]] = field(default_factory=list)


class Poller:
    def __init__(
        self,
        client: DiscordClient,
        config: Config,
        state_dir: Path,
        now: float | None = None,
    ) -> None:
        self.client = client
        self.config = config
        self.state_dir = state_dir
        self.state_path = state_dir / "state.json"
        self.dm_registry_path = state_dir / "dm-channels.json"
        self.now = time.time() if now is None else now

    def run(self, init: bool = False, dry_run: bool = False) -> PollResult:
        state = self._load_state()
        result = PollResult()

        if float(state.get("backoff_until", 0)) > self.now and not init:
            result.errors.append(
                {
                    "channel_id": None,
                    "error": "rate-limit backoff is active",
                    "retry_after": round(float(state["backoff_until"]) - self.now, 3),
                }
            )
            return result

        try:
            channels = self._discover_channels(result)
        except DiscordRateLimitError as error:
            state["backoff_until"] = self.now + error.retry_after
            result.errors.append(
                {
                    "channel_id": None,
                    "error": "rate limited by Discord",
                    "retry_after": error.retry_after,
                }
            )
            if init or not dry_run:
                self._save_state(state)
            return result
        state["channels"] = {channel["id"]: channel["name"] for channel in channels}
        cursors: dict[str, str] = state.setdefault("last_seen", {})

        for channel in channels:
            channel_id = channel["id"]
            try:
                cursor = cursors.get(channel_id)
                if cursor is None:
                    cursors[channel_id] = self._latest_message_id(channel_id)
                    continue

                messages = self._messages_after(channel_id, cursor)
                if not messages:
                    continue

                newest = max(int(message["id"]) for message in messages)
                if init or not dry_run:
                    cursors[channel_id] = str(newest)
                if init:
                    continue

                for message in sorted(messages, key=lambda item: int(item["id"])):
                    reasons = self.classify(message, channel)
                    if reasons:
                        result.triggers.append(
                            self._trigger_payload(message, channel, reasons)
                        )
            except DiscordRateLimitError as error:
                state["backoff_until"] = self.now + error.retry_after
                result.errors.append(
                    {
                        "channel_id": channel_id,
                        "error": "rate limited by Discord",
                        "retry_after": error.retry_after,
                    }
                )
                break
            except (DiscordApiError, KeyError, TypeError, ValueError) as error:
                result.errors.append(
                    {"channel_id": channel_id, "error": str(error)}
                )

        if init or not dry_run:
            self._save_state(state)
        return result

    def classify(self, message: dict[str, Any], channel: dict[str, Any]) -> list[str]:
        author = message.get("author") or {}
        author_id = str(author.get("id", ""))
        if (
            author_id == self.config.bot_user_id
            or author.get("bot")
            or message.get("webhook_id")
            or message.get("type", 0) not in MESSAGE_TYPES
        ):
            return []

        reasons: list[str] = []
        content = str(message.get("content") or "")
        mentioned_ids = {
            str(user.get("id")) for user in message.get("mentions") or []
        }
        referenced = message.get("referenced_message") or {}
        referenced_author = referenced.get("author") or {}

        if channel.get("dm"):
            reasons.append("direct_message")
        if self.config.bot_user_id in mentioned_ids:
            reasons.append("bot_mention")
        if str(referenced_author.get("id", "")) == self.config.bot_user_id:
            reasons.append("reply_to_bot")
        if mentioned_ids & self.config.owner_user_ids:
            reasons.append("owner_mention")
        if channel["id"] in self.config.trigger_channel_ids:
            reasons.append("trigger_channel")
        if channel["id"] not in self.config.excluded_channel_ids:
            folded = content.casefold()
            if any(word.casefold() in folded for word in self.config.trigger_words):
                reasons.append("trigger_word")

        return reasons

    def _discover_channels(self, result: PollResult) -> list[dict[str, Any]]:
        channels: list[dict[str, Any]] = []
        for guild_id in self.config.guild_ids:
            try:
                guild_channels = self.client.channels(guild_id)
            except DiscordRateLimitError:
                raise
            except DiscordApiError as error:
                result.errors.append(
                    {"channel_id": None, "guild_id": guild_id, "error": str(error)}
                )
                continue
            for channel in guild_channels:
                if channel.get("type") in TEXT_CHANNEL_TYPES:
                    channels.append(
                        {
                            "id": str(channel["id"]),
                            "name": str(channel.get("name") or channel["id"]),
                            "guild_id": guild_id,
                            "dm": False,
                        }
                    )

        if self.config.enable_direct_messages:
            channels.extend(self._dm_channels())
        return channels

    def _dm_channels(self) -> list[dict[str, Any]]:
        try:
            registry = json.loads(self.dm_registry_path.read_text(encoding="utf-8"))
        except (FileNotFoundError, json.JSONDecodeError, OSError):
            return []
        if not isinstance(registry, list):
            return []
        return [
            {
                "id": str(item["channel_id"]),
                "name": "DM:" + str(item.get("recipient") or "unknown"),
                "guild_id": None,
                "dm": True,
            }
            for item in registry
            if isinstance(item, dict) and item.get("channel_id")
        ]

    def _latest_message_id(self, channel_id: str) -> str:
        messages = self.client.messages(channel_id, limit=1)
        return str(messages[0]["id"]) if messages else "0"

    def _messages_after(self, channel_id: str, cursor: str) -> list[dict[str, Any]]:
        messages: list[dict[str, Any]] = []
        after = cursor
        for _ in range(self.config.max_pages_per_channel):
            page = self.client.messages(channel_id, limit=100, after=after)
            if not page:
                break
            messages.extend(page)
            after = str(max(int(message["id"]) for message in page))
            if len(page) < 100:
                break
        return messages

    @staticmethod
    def _trigger_payload(
        message: dict[str, Any],
        channel: dict[str, Any],
        reasons: list[str],
    ) -> dict[str, Any]:
        author = message.get("author") or {}
        return {
            "channel_id": channel["id"],
            "channel_name": channel["name"],
            "guild_id": channel.get("guild_id"),
            "message_id": str(message["id"]),
            "author": author.get("username", ""),
            "author_id": str(author.get("id", "")),
            "content": str(message.get("content") or "")[:500],
            "reasons": reasons,
            "is_direct_message": bool(channel.get("dm")),
        }

    def _load_state(self) -> dict[str, Any]:
        try:
            state = json.loads(self.state_path.read_text(encoding="utf-8"))
        except (FileNotFoundError, json.JSONDecodeError, OSError):
            state = {}
        if not isinstance(state, dict):
            state = {}
        state.setdefault("channels", {})
        state.setdefault("last_seen", {})
        return state

    def _save_state(self, state: dict[str, Any]) -> None:
        self.state_dir.mkdir(parents=True, exist_ok=True)
        temporary = self.state_path.with_suffix(".json.tmp")
        temporary.write_text(
            json.dumps(state, ensure_ascii=False, indent=2, sort_keys=True) + "\n",
            encoding="utf-8",
        )
        temporary.replace(self.state_path)


def main(argv: list[str] | None = None) -> int:
    args = list(sys.argv[1:] if argv is None else argv)
    state_dir = Path(
        os.environ.get("MUSE_DISCORD_STATE_DIR", DEFAULT_STATE_DIR)
    ).expanduser()
    config_path = Path(
        os.environ.get("MUSE_DISCORD_CONFIG", state_dir / "config.json")
    ).expanduser()

    try:
        config = Config.load(config_path)
        client = DiscordClient(dm_registry_path=state_dir / "dm-channels.json")
        result = Poller(client, config, state_dir).run(
            init="--init" in args,
            dry_run=os.environ.get("DRY") == "1",
        )
    except (OSError, ValueError, json.JSONDecodeError) as error:
        print(json.dumps({"error": str(error)}), file=sys.stderr)
        return 1

    if result.errors:
        print(json.dumps({"errors": result.errors}, ensure_ascii=False), file=sys.stderr)
    if result.triggers:
        print(json.dumps({"triggers": result.triggers}, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
