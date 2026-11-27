import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createHash } from 'node:crypto';
import type { AddressInfo } from 'node:net';

/** One served path. Tests mutate `routes` between runs to simulate upstream changes. */
export type Route =
  | { kind: 'body'; status?: number; body: string; etag?: string }
  | { kind: 'redirect'; location: string }
  | { kind: 'error' };

export interface FixtureServer {
  url: (path: string) => string;
  routes: Map<string, Route>;
  requests: { path: string; ifNoneMatch?: string }[];
  close: () => Promise<void>;
}

function respond(req: IncomingMessage, res: ServerResponse, route: Route): void {
  if (route.kind === 'error') {
    res.writeHead(500).end('boom');
    return;
  }
  if (route.kind === 'redirect') {
    res.writeHead(302, { location: route.location }).end();
    return;
  }

  const etag = route.etag ?? `"${createHash('md5').update(route.body).digest('hex')}"`;
  const ifNoneMatch = req.headers['if-none-match'];
  if (ifNoneMatch === etag) {
    res.writeHead(304, { etag }).end();
    return;
  }
  res.writeHead(route.status ?? 200, { etag, 'content-type': 'text/plain' }).end(route.body);
}

export async function startFixtureServer(): Promise<FixtureServer> {
  const routes = new Map<string, Route>();
  const requests: FixtureServer['requests'] = [];

  const server: Server = createServer((req, res) => {
    const path = req.url ?? '/';
    const ifNoneMatch = req.headers['if-none-match'];
    requests.push(ifNoneMatch === undefined ? { path } : { path, ifNoneMatch });
    const route = routes.get(path);
    if (!route) {
      res.writeHead(404).end('not found');
      return;
    }
    respond(req, res, route);
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;

  return {
    url: (path) => `http://127.0.0.1:${port}${path}`,
    routes,
    requests,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}
