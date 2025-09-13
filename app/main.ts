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

type Http_Method = 'GET' | 'POST' | 'PUT' | 'DELETE' | 'PATCH' | 'HEAD' | 'OPTIONS' | 'CONNECT' | 'TRACE';

class Request {
  readonly method: Http_Method;
  readonly urlPath: UrlPath;
  readonly version: string;
  readonly pathParams: Map<string, string>;
  readonly headers: Map<string, string>;
  readonly body?: Buffer;
  readonly shouldClose: boolean;

  constructor(rawRequest: Buffer) {
    const bodySeparatorIndex = rawRequest.indexOf("\r\n\r\n");

    const headBuffer = bodySeparatorIndex !== -1 ? rawRequest.subarray(0, bodySeparatorIndex) : rawRequest;
    const head = headBuffer.toString('utf-8');
    
    const headLines = head.split("\r\n");
    const requestLine = headLines.shift() || "";
    const [method, path, version] = requestLine.split(" ", 3);

    this.method = (method || "GET") as Http_Method;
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

    this.shouldClose = this.headers.get("connection") === "close";
  }
}

class Response {
  statusCode: number;
  statusText: string;
  headers: Map<string, string>;
  body?: Buffer;
  compressionMethod?: CompressionMethod;
  sent: boolean;

  private socket: net.Socket;

  constructor(statusCode: number, statusText: string, socket: net.Socket) {
    this.statusCode = statusCode;
    this.statusText = statusText;
    this.headers = new Map();
    this.socket = socket;
    this.sent = false;
  }

  setStatus(statusCode: number, statusText: string): Response {
    this.statusCode = statusCode;
    this.statusText = statusText;
    return this;
  }

  setHeader(key: string, value: string): Response {
    this.headers.set(key.toLowerCase(), value);
    return this;
  }

  setBodyTextPlain(data: Buffer): Response {
    this.setBody(data, "text/plain");
    return this;
  }

  setBodyOctetStream(data: Buffer): Response {
    this.setBody(data, "application/octet-stream");
    return this;
  }

  setBody(body: Buffer, contentType: string): Response {
    this.body = body;
    this.setHeader("Content-Length", body.length.toString());
    this.setHeader("Content-Type", contentType);
    return this;
  }

  setCompressionMethod(method: CompressionMethod): Response {
    this.compressionMethod = method;
    return this;
  }

  send(): void {
    if (this.compressionMethod && this.body) {
      const compressedBody = Bun.gzipSync(Buffer.from(this.body));

      this.setBodyTextPlain(Buffer.from(compressedBody));
      this.headers.set("Content-Encoding", this.compressionMethod);
    }

    let response = `HTTP/1.1 ${this.statusCode} ${this.statusText}\r\n`;
    for (const [key, value] of this.headers) {
      response += `${key}: ${value}\r\n`;
    }
    response += "\r\n";

    this.socket.write(response);

    if (this.body) {
      this.socket.write(this.body);
    }
    
    this.sent = true;
  }

  end(): void {
    this.setHeader("Connection", "close");
    this.socket.end();
  }
}

type Handler = (request: Request, response: Response) => Promise<boolean> | boolean;

class Router {
  segmentHandler: Map<Http_Method, Handler>;
  children: Map<string, Router>;
  pathParam: { param: string, router: Router } | undefined;

  constructor() {
    this.segmentHandler = new Map();
    this.children = new Map();
    this.pathParam = undefined;
  };

  addHandler(method: Http_Method, path: string, handler: Handler): Router {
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

  async handle(request: Request, response: Response): Promise<boolean> {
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
    return handler(request, response);
  }
};

type CompressionMethod = "gzip";

class Server {
  readonly port: number;
  readonly host: string;
  readonly router: Router;
  readonly server: net.Server;
  readonly publicDir?: string;
  readonly enabledCompressionMethods: Set<CompressionMethod>;

  constructor(port: number, host: string, publicDir?: string) {
    this.port = port;
    this.host = host;

    this.router = new Router();

    this.server = net.createServer((socket) => {
      socket.on("data", async (data) => {
        const request = new Request(data);
        const response = new Response(200, "OK", socket);

        const requestCompressionMethod = request.headers
          .get("accept-encoding")
          ?.split(",")
          .map(method => method.trim()) as CompressionMethod[] | undefined;
        
        for (const method of requestCompressionMethod || []) {
          if (this.enabledCompressionMethods.has(method)) {
            response.setCompressionMethod(method);
            break;
          }
        }

        const handled = await this.router.handle(request, response);

        if (!response.sent) {
          if (!handled)
            response.setStatus(404, "Not Found")
          else
            response.setStatus(200, "OK")

          response.send();
        }

        if (request.shouldClose) {
          response.end();
        }
      });

      socket.on("error", () => {
        if (!socket.closed) {
          socket.end("HTTP/1.1 500 Internal Server Error\r\n\r\n");
        }
      });

      socket.on("close", () => {
        socket.end();
      });
    });

    this.publicDir = publicDir;

    this.enabledCompressionMethods = new Set();
  }

  enableGzipCompression(): Server {
    this.enabledCompressionMethods.add("gzip");
    return this;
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

server.router.addHandler("GET", "/", (request, response) => {
  response
    .setStatus(200, "OK")
    .send();
  return true;
});

server.router.addHandler("GET", "/echo/:msg", (request, response) => {
  const msg = request.pathParams.get("msg");
  if (!msg) {
    response
      .setStatus(404, "Not Found")
      .send();
    return true;
  }

  response
    .setStatus(200, "OK")
    .setBodyTextPlain(Buffer.from(msg))
    .send();
  return true;
});

server.router.addHandler("GET", "/user-agent", (request, response) => {
  const userAgent = request.headers.get("user-agent") || "";
  response
    .setStatus(200, "OK")
    .setBodyTextPlain(Buffer.from(userAgent))
    .send();
  return true;
});

server.router.addHandler("GET", "/files/:filename", async (request, response) => {
  if (!server.publicDir) {
    response
      .setStatus(404, "Not Found")
      .send();
    return true;
  }

  const filename = request.pathParams.get("filename");
  if (!filename) {
    response
      .setStatus(404, "Not Found")
      .send();
    return true;
  }

  const filePath = path.join(server.publicDir, filename);
  try {
    const fileContents = await fs.promises.readFile(filePath);
    response
      .setStatus(200, "OK")
      .setBodyOctetStream(fileContents)
      .send();
  } catch (error) {
    response
      .setStatus(404, "Not Found")
      .send();
  }
  
  return true;
});

server.router.addHandler("POST", "/files/:filename", async (request, response) => {
  if (!server.publicDir) {
    response
      .setStatus(404, "Not Found")
      .send();
    return true;
  }

  const contentType = request.headers.get("content-type");
  if (!contentType) {
    response
      .setStatus(400, "Bad Request")
      .send();
    return true;
  }

  const contentLength = request.headers.get("content-length");
  if (!contentLength) {
    response
      .setStatus(400, "Bad Request")
      .send();
    return true;
  }

  const filename = request.pathParams.get("filename");
  if (!filename) {
    response
      .setStatus(404, "Not Found")
      .send();
    return true;
  }

  const filePath = path.join(server.publicDir, filename);
  try {
    await fs.promises.writeFile(filePath, request.body || Buffer.from(""), { flag: "w" });
    response
      .setStatus(201, "Created")
      .send();
  } catch (error) {
    response
      .setStatus(400, "Bad Request")
      .send();
  }
  
  return true;
});

// prettyPrintRouterRecursive(server.router);

server
  .enableGzipCompression()
  .start();
