#!/usr/bin/env python3
"""A small Discord REST client for a Muse persona bot.

The bot token is never read by this module. Muse stores the full
``Bot <token>`` value in the ``custom.discord-bot`` connection and swaps a
surrogate into the Authorization header only for requests to discord.com.
"""

from __future__ import annotations

import json
import os
import re
import sys
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable

sys.path.insert(0, "/opt/muse/skills/custom-connector-setup/bin")

from dynamic_credentials import add_surrogate_to_request, read_response_body  # noqa: E402

API_BASE = "https://discord.com/api/v10"
CREDENTIAL_NAME = "custom.discord-bot"
ALLOWED_HOSTS = ["discord.com"]
USER_AGENT = "muse-discord/0.1.0"
SNOWFLAKE_PATTERN = re.compile(r"^[0-9]{5,30}$")
DEFAULT_DM_REGISTRY = Path.home() / "hooks/state/discord-bot/dm-channels.json"


class DiscordApiError(RuntimeError):
    """Raised when Discord returns an unsuccessful response."""

    def __init__(self, status: int, payload: Any) -> None:
        super().__init__(f"Discord API request failed with status {status}")
        self.status = status
        self.payload = payload


class DiscordRateLimitError(DiscordApiError):
    """Raised when Discord asks the client to wait before retrying."""

    def __init__(self, payload: Any, retry_after: float) -> None:
        super().__init__(429, payload)
        self.retry_after = retry_after


@dataclass(frozen=True)
class ApiResponse:
    status: int
    data: Any


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args: Any, **kwargs: Any) -> None:
        raise RuntimeError("redirect refused; verify the Discord endpoint")


def require_snowflake(value: str, label: str = "id") -> str:
    """Return a Discord snowflake or reject values that could alter a path."""
    if not SNOWFLAKE_PATTERN.fullmatch(value):
        raise ValueError(f"invalid Discord {label}: {value!r}")
    return value


def require_content(value: str) -> str:
    if not value.strip():
        raise ValueError("message content must not be empty")
    if len(value) > 2000:
        raise ValueError("message content must be at most 2000 characters")
    return value


class DiscordClient:
    """Synchronous Discord REST client with an injectable transport."""

    def __init__(
        self,
        transport: Callable[[urllib.request.Request], ApiResponse] | None = None,
        dm_registry_path: Path | None = None,
    ) -> None:
        self._transport = transport or self._send_with_surrogate
        self.dm_registry_path = dm_registry_path or Path(
            os.environ.get("MUSE_DISCORD_DM_REGISTRY", DEFAULT_DM_REGISTRY)
        ).expanduser()

    def request(
        self,
        method: str,
        path: str,
        body: dict[str, Any] | None = None,
        query: dict[str, Any] | None = None,
    ) -> Any:
        if not path.startswith("/") or path.startswith("//"):
            raise ValueError("API path must be an absolute Discord API path")

        url = API_BASE + path
        if query:
            url += "?" + urllib.parse.urlencode(query)

        data = None
        headers = {"Accept": "application/json", "User-Agent": USER_AGENT}
        if body is not None:
            data = json.dumps(body, ensure_ascii=False).encode("utf-8")
            headers["Content-Type"] = "application/json"

        request = urllib.request.Request(url, data=data, headers=headers, method=method)
        response = self._transport(request)

        if response.status == 429:
            retry_after = 1.0
            if isinstance(response.data, dict):
                try:
                    retry_after = max(0.0, float(response.data.get("retry_after", 1.0)))
                except (TypeError, ValueError):
                    retry_after = 1.0
            raise DiscordRateLimitError(response.data, retry_after)
        if response.status >= 400:
            raise DiscordApiError(response.status, response.data)
        return response.data

    @staticmethod
    def _send_with_surrogate(request: urllib.request.Request) -> ApiResponse:
        add_surrogate_to_request(
            request,
            CREDENTIAL_NAME,
            allowed_hosts=ALLOWED_HOSTS,
        )
        opener = urllib.request.build_opener(_NoRedirect())
        try:
            with opener.open(request, timeout=30) as response:
                raw = read_response_body(response)
                return ApiResponse(response.status, _decode_json(raw))
        except urllib.error.HTTPError as error:
            raw = error.read()
            return ApiResponse(error.code, _decode_json(raw))

    def me(self) -> Any:
        return self.request("GET", "/users/@me")

    def guilds(self) -> Any:
        return self.request("GET", "/users/@me/guilds")

    def channels(self, guild_id: str) -> Any:
        guild_id = require_snowflake(guild_id, "guild id")
        return self.request("GET", f"/guilds/{guild_id}/channels")

    def messages(
        self,
        channel_id: str,
        limit: int = 10,
        after: str | None = None,
    ) -> Any:
        channel_id = require_snowflake(channel_id, "channel id")
        query: dict[str, Any] = {"limit": max(1, min(limit, 100))}
        if after is not None:
            query["after"] = require_snowflake(after, "message id")
        return self.request("GET", f"/channels/{channel_id}/messages", query=query)

    def post(self, channel_id: str, content: str) -> Any:
        channel_id = require_snowflake(channel_id, "channel id")
        return self.request(
            "POST",
            f"/channels/{channel_id}/messages",
            {"content": require_content(content), "allowed_mentions": {"parse": []}},
        )

    def reply(self, channel_id: str, message_id: str, content: str) -> Any:
        channel_id = require_snowflake(channel_id, "channel id")
        message_id = require_snowflake(message_id, "message id")
        return self.request(
            "POST",
            f"/channels/{channel_id}/messages",
            {
                "content": require_content(content),
                "allowed_mentions": {"parse": [], "replied_user": False},
                "message_reference": {
                    "message_id": message_id,
                    "fail_if_not_exists": False,
                },
            },
        )

    def typing(self, channel_id: str) -> Any:
        channel_id = require_snowflake(channel_id, "channel id")
        return self.request("POST", f"/channels/{channel_id}/typing")

    def react(self, channel_id: str, message_id: str, emoji: str) -> Any:
        channel_id = require_snowflake(channel_id, "channel id")
        message_id = require_snowflake(message_id, "message id")
        encoded = urllib.parse.quote(emoji, safe="")
        return self.request(
            "PUT",
            f"/channels/{channel_id}/messages/{message_id}/reactions/{encoded}/@me",
        )

    def open_dm(self, recipient_id: str) -> Any:
        recipient_id = require_snowflake(recipient_id, "user id")
        channel = self.request(
            "POST",
            "/users/@me/channels",
            {"recipient_id": recipient_id},
        )
        if isinstance(channel, dict) and channel.get("id"):
            self._register_dm(channel, recipient_id)
        return channel

    def send_dm(self, recipient_id: str, content: str) -> Any:
        channel = self.open_dm(recipient_id)
        return self.post(str(channel["id"]), content)

    def _register_dm(self, channel: dict[str, Any], recipient_id: str) -> None:
        path = self.dm_registry_path
        try:
            registry = json.loads(path.read_text(encoding="utf-8"))
            if not isinstance(registry, list):
                registry = []
        except (FileNotFoundError, json.JSONDecodeError, OSError):
            registry = []

        channel_id = str(channel["id"])
        if any(item.get("channel_id") == channel_id for item in registry):
            return

        recipients = channel.get("recipients") or [{}]
        registry.append(
            {
                "channel_id": channel_id,
                "recipient_id": recipient_id,
                "recipient": recipients[0].get("username", ""),
            }
        )
        path.parent.mkdir(parents=True, exist_ok=True)
        temporary = path.with_suffix(path.suffix + ".tmp")
        temporary.write_text(
            json.dumps(registry, ensure_ascii=False, indent=2) + "\n",
            encoding="utf-8",
        )
        temporary.replace(path)


def _decode_json(raw: bytes) -> Any:
    if not raw:
        return {}
    text = raw.decode("utf-8", errors="replace")
    try:
        return json.loads(text)
    except json.JSONDecodeError:
        return {"error": text}


def main(argv: list[str] | None = None) -> int:
    args = list(sys.argv[1:] if argv is None else argv)
    command = args[0] if args else "me"
    client = DiscordClient()

    try:
        if command == "me":
            result = client.me()
        elif command == "guilds":
            result = client.guilds()
        elif command == "channels":
            result = client.channels(args[1])
        elif command == "messages":
            result = client.messages(args[1], int(args[2]) if len(args) > 2 else 10)
        elif command == "post":
            result = client.post(args[1], args[2])
        elif command == "reply":
            result = client.reply(args[1], args[2], args[3])
        elif command == "typing":
            result = client.typing(args[1])
        elif command == "react":
            result = client.react(args[1], args[2], args[3])
        elif command == "dm":
            result = client.send_dm(args[1], args[2])
        else:
            print(f"unknown command: {command}", file=sys.stderr)
            return 2
    except (DiscordApiError, IndexError, ValueError) as error:
        print(json.dumps({"error": str(error)}, ensure_ascii=False), file=sys.stderr)
        return 1

    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
