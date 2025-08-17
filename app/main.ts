import * as net from "net";
import * as fs from "fs";
import * as path from "path";

// Debug Stuff
function prettyPrintHandlerTreeRecursive(handlerTree: HandlerTree, indent: string = ""): void {
  if (handlerTree.handler) {
    console.log(`${indent}Handler set`);
  } else {
    console.log(`${indent}No handler`);
  }

  if (handlerTree.pathParam) {
    console.log(`${indent}Path param: ${handlerTree.pathParam.param}`);
    prettyPrintHandlerTreeRecursive(handlerTree.pathParam.handlerTree, indent + "  ");
  } else {
    console.log(`${indent}No path param`);
  }

  for (const [key, value] of handlerTree.children) {
    console.log(`${indent}Child: ${key}`);
    prettyPrintHandlerTreeRecursive(value, indent + "  ");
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

class Request {
  readonly method: string;
  readonly urlPath: UrlPath;
  readonly pathParams: Map<string, string>;
  readonly headers: Map<string, string>;
  readonly body: string;

  constructor(rawRequest: Buffer<ArrayBufferLike>) {
    const rawData = rawRequest.toString();
    const lines = rawData.split("\r\n");
    
    const requestLine = lines.shift() || "";
    const [method, path] = requestLine.split(" ");
    this.method = method || "GET";
    this.urlPath = new UrlPath(path || "/");

    this.pathParams = new Map();

    this.headers = new Map();
    let bodyStartIndex = -1;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (line === "") {
        bodyStartIndex = i + 1;
        break;
      }

      const [key, value] = line.split(": ", 2);
      if (key && value) {
        this.headers.set(key.toLowerCase(), value);
      }
    }

    this.body = bodyStartIndex !== -1 ? lines.slice(bodyStartIndex).join("\r\n") : "";
  }
}

type Handler = (request: Request, socket: net.Socket) => boolean;
type HandlerTree = {
  handler: Handler | undefined;
  children: Map<string, HandlerTree>;
  pathParam: { param: string, handlerTree: HandlerTree } | undefined;
};

class HandleController {
  handlers: HandlerTree;

  constructor() {
    this.handlers = {
      handler: undefined,
      children: new Map(),
      pathParam: undefined,
    };
  };

  // build a tree-like handlers
  addHandler(path: string, handler: (request: Request, socket: net.Socket) => boolean): HandleController {
    const urlPath = new UrlPath(path);
    const segments = urlPath.segments;

    let current = this.handlers;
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
            handlerTree: {
              handler: undefined,
              children: new Map(),
              pathParam: undefined,
            }
          };
        }

        current = current.pathParam.handlerTree;
        continue;
      }
      
      if (!current.children.has(segment)) {
        current.children.set(segment, {
          handler: undefined,
          children: new Map(),
          pathParam: undefined,
        });

        current = current.children.get(segment)!;
      }
    }

    current.handler = handler;
    return this;
  }

  handle(request: Request, socket: net.Socket): boolean {
    let current = this.handlers;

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
        current = current.pathParam.handlerTree;
        continue;
      }

      current = current.children.get(segment)!;
    }

    const handler = current.handler;
    if (!handler) {
      return false;
    }

    return handler(request, socket);
  }
}

class Server {
  readonly port: number;
  readonly host: string;
  readonly handleController: HandleController;
  readonly server: net.Server;
  readonly publicDir?: string;

  constructor(port: number, host: string, publicDir?: string) {
    this.port = port;
    this.host = host;

    this.handleController = new HandleController();

    this.server = net.createServer((socket) => {
      socket.on("data", (data) => {
        const request = new Request(data);

        if (!this.handleController.handle(request, socket)) {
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

server.handleController.addHandler("/", (request, socket) => {
  socket.end("HTTP/1.1 200 OK\r\n\r\n");
  return true;
});

server.handleController.addHandler("/echo/:msg", (request, socket) => {
  const msg = request.pathParams.get("msg");
  if (!msg) {
    socket.end("HTTP/1.1 200 OK\r\n\r\n");
    return true;
  }

  socket.end(`HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: ${msg.length}\r\n\r\n${msg}`);
  return true;
});

server.handleController.addHandler("/user-agent", (request, socket) => {
  const userAgent = request.headers.get("user-agent") || "";
  socket.end(`HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: ${userAgent.length}\r\n\r\n${userAgent}`);
  return true;
});

server.handleController.addHandler("/files/:filename", (request, socket) => {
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
  if (fs.existsSync(filePath)) {
    const fileContents = fs.readFileSync(filePath);
    socket.end(`HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nContent-Length: ${fileContents.length}\r\n\r\n${fileContents.toString()}`);
  } else {
    socket.end("HTTP/1.1 404 Not Found\r\n\r\n");
  }
  
  return true;
});

// prettyPrintHandlerTreeRecursive(server.handleController.handlers);

server.start();
