import asyncio
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock

from google.genai import live, types

from translate import receive_responses


class TranslationTurnsTest(unittest.IsolatedAsyncioTestCase):
    async def test_receive_continues_across_completed_turns(self):
        def audio(value):
            return types.LiveServerMessage(
                server_content=types.LiveServerContent(
                    model_turn=types.Content(parts=[types.Part(inline_data=types.Blob(data=value))])
                )
            )

        complete = types.LiveServerMessage(server_content=types.LiveServerContent(turn_complete=True))
        session = SimpleNamespace(
            _receive=AsyncMock(side_effect=[audio(b"one"), complete, audio(b"two"), complete, None])
        )
        session.receive = lambda: live.AsyncSession.receive(session)
        output = asyncio.Queue()
        await asyncio.wait_for(receive_responses(session, output), timeout=2)
        self.assertEqual(output.qsize(), 2)
        self.assertEqual(output.get_nowait(), b"one")
        self.assertEqual(output.get_nowait(), b"two")
        self.assertEqual(session._receive.await_count, 5)
