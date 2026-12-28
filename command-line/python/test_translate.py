import asyncio
import unittest
from unittest.mock import AsyncMock, patch

import translate


class TranslateStreamTest(unittest.IsolatedAsyncioTestCase):
    async def test_incomplete_final_sample_is_not_sent(self):
        reader = asyncio.StreamReader()
        reader.feed_data(b"\x00")
        reader.feed_eof()
        audio = asyncio.Queue()
        process = AsyncMock(stdout=reader, returncode=0)

        with patch.object(asyncio, "create_subprocess_exec", return_value=process):
            with self.assertRaisesRegex(ValueError, "Incomplete PCM16"):
                await translate.stream_audio_url("test", audio)
        self.assertTrue(audio.empty())

    async def test_short_pipe_reads_keep_sample_boundaries_and_final_chunk(self):
        reader = asyncio.StreamReader()
        pcm = b"\x00\x01" * (translate.CHUNK_SIZE + 3)
        reader.feed_data(pcm[:3])
        loop = asyncio.get_running_loop()
        loop.call_soon(reader.feed_data, pcm[3:])
        loop.call_soon(reader.feed_eof)
        process = AsyncMock(stdout=reader, returncode=0)
        audio = asyncio.Queue()
        monitor = asyncio.Queue()

        with patch.object(asyncio, "create_subprocess_exec", return_value=process):
            await translate.stream_audio_url("test", audio, monitor, volume=0.5)

        self.assertEqual(audio.qsize(), 2)
        self.assertEqual(audio.get_nowait(), pcm[:-6])
        self.assertEqual(audio.get_nowait(), pcm[-6:])
        self.assertEqual(monitor.qsize(), 2)
        self.assertEqual(monitor.get_nowait() + monitor.get_nowait(), b"\x80\x00" * (len(pcm) // 2))
