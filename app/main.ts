import * as net from "net";
import * as fs from "fs";
import * as path from "path";

// Debug Stuff
function prettyPrintRouterRecursive(router: Router, indent: string = ""): void {
  for (const [key, value] of router.segmentHandler) {
    console.log(`${indent}Segment handler: ${key} is set`);
  }

  if (router.pathParam) {
    console.log(`${indent}Path param: ${router.pathParam.param}`);
    prettyPrintRouterRecursive(router.pathParam.router, indent + "  ");
  }

  for (const [key, value] of router.children) {
    console.log(`${indent}Child: ${key}`);
    prettyPrintRouterRecursive(value, indent + "  ");
  }
}

class UrlPath {
  readonly segments: string[];

  constructor(path: string) {
    if (path.startsWith("/")) {
      // remove the first "/"
      path = path.slice(1);
    }

    this.segments = path.split("/");
  }
}

type METHOD = 'GET' | 'POST' | 'PUT' | 'DELETE' | 'PATCH' | 'HEAD' | 'OPTIONS' | 'CONNECT' | 'TRACE';

class Request {
  readonly method: METHOD;
  readonly urlPath: UrlPath;
  readonly version: string;
  readonly pathParams: Map<string, string>;
  readonly headers: Map<string, string>;
  readonly body?: Buffer;

  constructor(rawRequest: Buffer) {
    const bodySeparatorIndex = rawRequest.indexOf("\r\n\r\n");

    const headBuffer = bodySeparatorIndex !== -1 ? rawRequest.subarray(0, bodySeparatorIndex) : rawRequest;
    const head = headBuffer.toString('utf-8');
    
    const headLines = head.split("\r\n");
    const requestLine = headLines.shift() || "";
    const [method, path, version] = requestLine.split(" ", 3);

    this.method = (method || "GET") as METHOD;
    this.urlPath = new UrlPath(path || "/");
    this.version = version || "HTTP/1.1";

    this.pathParams = new Map();

    this.headers = new Map();
    for (const line of headLines) {
      if (line === "") {
        break;
      }

      const [key, value] = line.split(": ", 2);
      if (key && value) {
        this.headers.set(key.toLowerCase(), value);
      }
    }

    const bodyBuffer = bodySeparatorIndex !== -1 ? rawRequest.subarray(bodySeparatorIndex + 4) : undefined;
    this.body = bodyBuffer;

    const contentLength = this.headers.get("content-length");
    if (contentLength) {
      const contentLengthNumber = parseInt(contentLength);
      if (!isNaN(contentLengthNumber)) {
        this.body = this.body?.subarray(0, contentLengthNumber);
      }
    }
  }
}

type Handler = (request: Request, socket: net.Socket) => Promise<boolean> | boolean;

class Router {
  segmentHandler: Map<METHOD, Handler>;
  children: Map<string, Router>;
  pathParam: { param: string, router: Router } | undefined;

  constructor() {
    this.segmentHandler = new Map();
    this.children = new Map();
    this.pathParam = undefined;
  };

  addHandler(method: METHOD, path: string, handler: Handler): Router {
    const segments = new UrlPath(path).segments;

    let current: Router = this;
    for (const segment of segments) {
      if (segment === "") {
        // Skip traversing, treat as root
        break;
      }

      if (segment.startsWith(":")) {
        const paramName = segment.slice(1);

        if (current.pathParam && current.pathParam.param !== paramName) {
          throw new Error(`Path parameter ${paramName} already exists`);
        }

        if (!current.pathParam) {
          current.pathParam = { 
            param: paramName, 
            router: new Router()
          };
        }
        current = current.pathParam.router;
        continue;
      }
      
      if (!current.children.has(segment)) {
        current.children.set(segment, new Router());
      }
      current = current.children.get(segment)!;
    }

    current.segmentHandler.set(method, handler);
    return this;
  }

  async handle(request: Request, socket: net.Socket): Promise<boolean> {
    const method = request.method;
    let current: Router = this;

    for (const segment of request.urlPath.segments) {
      if (segment === "") {
        // Skip the root segment
        break;
      }

      if (!current.children.has(segment)) {
        if (!current.pathParam) {
          return false;
        }

        request.pathParams.set(current.pathParam.param, segment);
        current = current.pathParam.router;
        continue;
      }

      current = current.children.get(segment)!;
    }

    const handler = current.segmentHandler.get(method);
    if (!handler) {
      return false;
    }
    return handler(request, socket);
  }
};

class Server {
  readonly port: number;
  readonly host: string;
  readonly router: Router;
  readonly server: net.Server;
  readonly publicDir?: string;

  constructor(port: number, host: string, publicDir?: string) {
    this.port = port;
    this.host = host;

    this.router = new Router();

    this.server = net.createServer((socket) => {
      socket.on("data", async (data) => {
        const request = new Request(data);

        if (!await this.router.handle(request, socket)) {
          if (!socket.closed) {
            socket.end("HTTP/1.1 404 Not Found\r\n\r\n");
          }
          return;
        }

        if (!socket.closed) {
          socket.end("HTTP/1.1 200 OK\r\n\r\n");
        }
      });

      socket.on("error", () => {
        if (!socket.closed) {
          socket.end("HTTP/1.1 404 Not Found\r\n\r\n");
        }
      });

      socket.on("close", () => {
        socket.end();
      });
    });

    this.publicDir = publicDir;
  }

  start(): Server {
    this.server.listen(this.port, this.host);
    return this;
  }
}

const args = process.argv.slice(2);
const dirIndex = args.indexOf("--directory");
let directory = undefined;
if (dirIndex !== -1 && args[dirIndex + 1]) {
  directory = args[dirIndex + 1];
}

const server = new Server(4221, "localhost", directory);

server.router.addHandler("GET", "/", (request, socket) => {
  socket.end("HTTP/1.1 200 OK\r\n\r\n");
  return true;
});

server.router.addHandler("GET", "/echo/:msg", (request, socket) => {
  const msg = request.pathParams.get("msg");
  if (!msg) {
    socket.end("HTTP/1.1 200 OK\r\n\r\n");
    return true;
  }

  socket.end(`HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: ${msg.length}\r\n\r\n${msg}`);
  return true;
});

server.router.addHandler("GET", "/user-agent", (request, socket) => {
  const userAgent = request.headers.get("user-agent") || "";
  socket.end(`HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: ${userAgent.length}\r\n\r\n${userAgent}`);
  return true;
});

server.router.addHandler("GET", "/files/:filename", async (request, socket) => {
  if (!server.publicDir) {
    socket.end("HTTP/1.1 404 Not Found\r\n\r\n");
    return true;
  }

  const filename = request.pathParams.get("filename");
  if (!filename) {
    socket.end("HTTP/1.1 404 Not Found\r\n\r\n");
    return true;
  }

  const filePath = path.join(server.publicDir, filename);
  try {
    const fileContents = await fs.promises.readFile(filePath);
    socket.end(`HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nContent-Length: ${fileContents.length}\r\n\r\n${fileContents.toString()}`);
  } catch (error) {
    socket.end("HTTP/1.1 404 Not Found\r\n\r\n");
  }
  
  return true;
});

server.router.addHandler("POST", "/files/:filename", async (request, socket) => {
  if (!server.publicDir) {
    socket.end("HTTP/1.1 404 Not Found\r\n\r\n");
    return true;
  }

  const contentType = request.headers.get("content-type");
  if (!contentType) {
    socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
    return true;
  }

  const contentLength = request.headers.get("content-length");
  if (!contentLength) {
    socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
    return true;
  }

  const filename = request.pathParams.get("filename");
  if (!filename) {
    socket.end("HTTP/1.1 404 Not Found\r\n\r\n");
    return true;
  }
  const filePath = path.join(server.publicDir, filename);
  
  try {
    await fs.promises.writeFile(filePath, request.body || Buffer.from(""), { flag: "w" });
    socket.end(`HTTP/1.1 201 Created\r\n\r\n`);
  } catch (error) {
    socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
  }
  
  return true;
});

// prettyPrintRouterRecursive(server.router);

server.start();
