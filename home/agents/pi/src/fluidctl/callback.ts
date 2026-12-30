import { createServer, type ServerResponse } from "node:http";

const HOST = "127.0.0.1";
const PORT = 33423;
const PATH = "/callback";

export const REDIRECT_URI = `http://${HOST}:${PORT}${PATH}`;

export function authorizationCode(url: URL, state: string): string {
  const params = url.searchParams;

  if (params.get("state") !== state) {
    throw new Error("The sign-in response is from a different login");
  }

  const error = params.get("error");

  if (error !== null) {
    throw new Error(`Fluidstack sign-in failed: ${params.get("error_description") ?? error}`);
  }

  const code = params.get("code");

  if (code === null) {
    throw new Error("The sign-in response has no code");
  }

  return code;
}

function reply(response: ServerResponse, status: number, text: string): void {
  response.writeHead(status, {
    "content-type": "text/plain; charset=utf-8",
    "cache-control": "no-store",
    connection: "close",
  });

  response.end(`${text}\n`);
}

export async function listenForCode(
  state: string,
  signal: AbortSignal,
): Promise<{ code: Promise<string> }> {
  const { promise: code, resolve, reject } = Promise.withResolvers<string>();

  // Prevents an unhandled rejection if login() fails first.
  code.catch(() => undefined);

  const server = createServer((request, response) => {
    const url = URL.parse(request.url ?? "/", REDIRECT_URI);

    if (url === null) {
      reply(response, 400, "Bad request.");

      return;
    }

    if (url.pathname !== PATH || url.searchParams.get("state") !== state) {
      reply(response, 404, "Not found.");

      return;
    }

    try {
      resolve(authorizationCode(url, state));
      reply(response, 200, "Code received. Return to pi to finish signing in.");
    } catch (cause) {
      reject(cause);
      reply(response, 400, "Sign-in failed. Return to pi for details.");
    }
  });

  await new Promise<void>((listening, failed) => {
    server.once("error", failed);
    server.listen(PORT, HOST, listening);
  });

  const close = () => {
    reject(new Error("Login cancelled"));
    server.close();
  };

  if (signal.aborted) {
    close();
  } else {
    signal.addEventListener("abort", close, { once: true });
  }

  return { code };
}
