import * as net from "net";

const server = net.createServer((socket) => {
  socket.on("data", (data) => {
    const rawData = data.toString();
    const requestLine = rawData.split("\r\n")[0];
    const url = requestLine.split(" ")[1];

    if (url === "/") {
      return socket.end("HTTP/1.1 200 OK\r\n\r\n")
    }

    socket.end("HTTP/1.1 404 Not Found\r\n\r\n");
  });

  socket.on("close", () => {
    socket.end();
  });
});

server.listen(4221, "localhost");
