import json
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from discord_api import ApiResponse, DiscordClient, DiscordRateLimitError  # noqa: E402
from discord_poll import Config, Poller  # noqa: E402


def config() -> Config:
    return Config.from_dict(
        {
            "bot_user_id": "100000000000000001",
            "guild_ids": ["200000000000000001"],
            "owner_user_ids": ["300000000000000001"],
            "trigger_channel_ids": ["400000000000000001"],
            "excluded_channel_ids": ["400000000000000002"],
            "trigger_words": ["Muse"],
        }
    )


def message(message_id: str, content: str, **overrides):
    data = {
        "id": message_id,
        "type": 0,
        "content": content,
        "author": {"id": "500000000000000001", "username": "alice", "bot": False},
        "mentions": [],
    }
    data.update(overrides)
    return data


class FakeClient:
    def __init__(self, channels, messages):
        self._channels = channels
        self._messages = messages
        self.calls = []

    def channels(self, guild_id):
        return self._channels

    def messages(self, channel_id, limit=10, after=None):
        self.calls.append((channel_id, limit, after))
        value = self._messages[channel_id]
        if isinstance(value, Exception):
            raise value
        if after is None:
            return value[-limit:]
        return [item for item in value if int(item["id"]) > int(after)][:limit]


class ClassifyTests(unittest.TestCase):
    def setUp(self):
        self.poller = Poller(FakeClient([], {}), config(), Path("/tmp"))

    def test_bot_mention_and_trigger_word(self):
        channel = {"id": "400000000000000009", "name": "general", "dm": False}
        item = message(
            "600000000000000001",
            "hello Muse",
            mentions=[{"id": "100000000000000001"}],
        )
        self.assertEqual(
            self.poller.classify(item, channel),
            ["bot_mention", "trigger_word"],
        )

    def test_owner_mention_is_classified_separately(self):
        channel = {"id": "400000000000000009", "name": "general", "dm": False}
        item = message(
            "600000000000000001",
            "please check this",
            mentions=[{"id": "300000000000000001"}],
        )
        self.assertEqual(self.poller.classify(item, channel), ["owner_mention"])

    def test_bots_webhooks_and_excluded_words_are_ignored(self):
        channel = {"id": "400000000000000002", "name": "quiet", "dm": False}
        self.assertEqual(
            self.poller.classify(message("600000000000000001", "Muse"), channel),
            [],
        )
        bot_message = message(
            "600000000000000002",
            "Muse",
            author={"id": "500000000000000002", "username": "bot", "bot": True},
        )
        self.assertEqual(self.poller.classify(bot_message, channel), [])


class PollerTests(unittest.TestCase):
    def test_channel_error_does_not_block_other_channels(self):
        channels = [
            {"id": "400000000000000001", "name": "chat", "type": 0},
            {"id": "400000000000000002", "name": "locked", "type": 0},
        ]
        messages = {
            "400000000000000001": [message("600000000000000002", "hello")],
            "400000000000000002": DiscordRateLimitError({}, 2.5),
        }
        with tempfile.TemporaryDirectory() as directory:
            state_dir = Path(directory)
            (state_dir / "state.json").write_text(
                json.dumps(
                    {
                        "last_seen": {
                            "400000000000000001": "600000000000000001",
                            "400000000000000002": "600000000000000001",
                        }
                    }
                )
            )
            poller = Poller(FakeClient(channels, messages), config(), state_dir, now=100)
            result = poller.run()

            self.assertEqual(len(result.triggers), 1)
            self.assertEqual(result.triggers[0]["reasons"], ["trigger_channel"])
            self.assertEqual(result.errors[0]["retry_after"], 2.5)
            state = json.loads((state_dir / "state.json").read_text())
            self.assertEqual(state["backoff_until"], 102.5)

    def test_pagination_advances_only_through_fetched_messages(self):
        channel_id = "400000000000000001"
        items = [
            message(str(600000000000000000 + index), "hello")
            for index in range(1, 151)
        ]
        client = FakeClient(
            [{"id": channel_id, "name": "chat", "type": 0}],
            {channel_id: items},
        )
        with tempfile.TemporaryDirectory() as directory:
            state_dir = Path(directory)
            (state_dir / "state.json").write_text(
                json.dumps({"last_seen": {channel_id: "600000000000000000"}})
            )
            result = Poller(client, config(), state_dir).run()
            self.assertEqual(len(result.triggers), 150)
            self.assertEqual(len(client.calls), 2)


class ClientTests(unittest.TestCase):
    def test_rate_limit_response_exposes_retry_after(self):
        client = DiscordClient(
            transport=lambda request: ApiResponse(429, {"retry_after": 1.25})
        )
        with self.assertRaises(DiscordRateLimitError) as raised:
            client.me()
        self.assertEqual(raised.exception.retry_after, 1.25)

    def test_post_disables_implicit_mentions(self):
        captured = {}

        def transport(request):
            captured["body"] = json.loads(request.data.decode("utf-8"))
            return ApiResponse(200, {"id": "600000000000000001"})

        client = DiscordClient(transport=transport)
        client.post("400000000000000001", "hello @everyone")
        self.assertEqual(captured["body"]["allowed_mentions"], {"parse": []})


if __name__ == "__main__":
    unittest.main()
