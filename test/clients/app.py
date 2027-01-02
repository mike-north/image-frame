"""An AI app written with the official Python SDK. It works with version 1 and version 2 of it.

It prints "OPEN <address>" to have the owner sign it in, and reads where that led from standard input.
After that, each line it reads is a tool to call, as JSON. It prints what the tool answered.
"""

import asyncio
import json
import sys
from urllib.parse import parse_qs, urlparse

from mcp.client.auth import OAuthClientProvider
from mcp.shared.auth import OAuthClientMetadata


class Storage:
    """Keeps the sign-in in memory."""

    tokens = client = None

    async def get_tokens(self):
        return self.tokens

    async def set_tokens(self, tokens):
        self.tokens = tokens

    async def get_client_info(self):
        return self.client

    async def set_client_info(self, client):
        self.client = client


async def read_line():
    return (await asyncio.to_thread(sys.stdin.readline)).strip()


async def open_page(address):
    print("OPEN", address, flush=True)


async def come_back():
    answer = {name: values[0] for name, values in parse_qs(urlparse(await read_line()).query).items()}
    try:
        from mcp.client.auth import AuthorizationCodeResult
    except ImportError:  # Version 1
        return answer["code"], answer["state"]
    return AuthorizationCodeResult(code=answer["code"], state=answer["state"], iss=answer.get("iss"))


async def use(call_tool):
    while line := await read_line():
        wanted = json.loads(line)
        result = await call_tool(wanted["name"], wanted["arguments"])
        print("RESULT", result.content[0].text, flush=True)


async def main(address):
    # Says nothing about how it proves who it is, as most apps do. The SDK then chooses.
    about = OAuthClientMetadata(
        client_name="Python app", redirect_uris=["http://localhost:3030/callback"]
    )
    auth = OAuthClientProvider(address, about, Storage(), open_page, come_back)
    try:
        from mcp import Client
    except ImportError:  # Version 1
        from mcp import ClientSession
        from mcp.client.streamable_http import streamablehttp_client

        async with streamablehttp_client(address, auth=auth) as (read, write, _):
            async with ClientSession(read, write) as session:
                await session.initialize()
                await use(session.call_tool)
    else:
        async with Client(address, auth=auth) as client:
            await use(client.call_tool)


asyncio.run(main(sys.argv[1]))
