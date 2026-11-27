import { type APIRequest } from '../runtimes/request_interface';
import { type Channel } from './channel_interface';
import { RequestID } from './id_generator';
import { createRequestMessage } from '../runtimes/request_msg';

export class CommandError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CommandError';
    Error.captureStackTrace(this, CommandError);
  }
}

export class RequestsManager {
  private requests: Map<RequestID, APIRequest<any>>;
  private _pendingBulks: Array<{
    waiting: Set<number>;
    resolve: () => void;
  }> = [];
  private readonly onDataListener: (data: string) => Promise<void>;
  private listeningOn: Channel | undefined;

  constructor() {
    this.requests = new Map<RequestID, APIRequest<any>>();
    this.onDataListener = this.onRequestData.bind(this);
  }

  private listenTo(connection: Channel): void {
    if (this.listeningOn === connection) return;
    if (this.listeningOn !== undefined)
      this.listeningOn.removeOnData(this.onDataListener);
    connection.addOnData(this.onDataListener);
    this.listeningOn = connection;
  }

  async onRequestData(data: string): Promise<void> {
    const msg = createRequestMessage(data);
    if (msg === undefined) return;

    const req = this.requests.get(msg.id);
    if (req === undefined) {
      throw new Error(
        `No request handler registered for response with id '${msg.id}'. Response: ${data}`,
      );
    }

    await req.processRequestMessage(msg);
    if (req.isResolved()) {
      if (req.isSubscriptionClosed()) this.requests.delete(req.id);
      for (const bulk of [...this._pendingBulks]) {
        bulk.waiting.delete(req.id);
        if (bulk.waiting.size === 0) {
          this._pendingBulks = this._pendingBulks.filter((b) => b !== bulk);
          bulk.resolve();
        }
      }
    }
    return;
  }

  async sendRequest<T>(
    connection: Channel,
    request: APIRequest<T>,
    timeoutMs: number | undefined = undefined, // TODO handle timeouts
    bulkRequests: boolean = true,
  ): Promise<T> {
    await this.sendRequests(connection, [request], bulkRequests, timeoutMs);
    return request.responseContent;
  }

  async sendRequests<T>(
    connection: Channel,
    requests: Array<APIRequest<T>>,
    bulkRequests: boolean,
    _timeoutMs?: number,
  ): Promise<void> {
    if (bulkRequests) {
      await this.sendInBulk(connection, requests, _timeoutMs);
    } else {
      await this.sendInSequence(connection, requests, _timeoutMs);
    }
  }

  private async sendSubRequests(
    connection: Channel,
    requests: APIRequest<any>[],
    start: number,
    end: number,
    _timeoutMs?: number,
  ): Promise<void> {
    let data = '';
    const waiting = new Set<number>();
    for (let idx = start; idx < end && idx < requests.length; idx++) {
      const request = requests[idx];
      if (this.requests.has(request.id)) {
        const oldReq = this.requests.get(request.id)!;
        throw new Error(
          `two requests send with identical id '${request.id}'.\nOld Request: '${oldReq.description()}'\nCurrent Request:'${request.description()}'`,
        );
      }

      data += request.getData();
      waiting.add(request.id);
      this.requests.set(request.id, request);
    }

    const p = new Promise<void>((resolve) => {
      if (waiting.size === 0) resolve();
      else this._pendingBulks.push({ waiting, resolve });
    });

    const successful = await connection.send(data);
    if (!successful) {
      throw new CommandError(
        `could not send content of multiple requests to channel. Content: '${data}'`,
      );
    }
    await p;
  }

  private async sendInBulk<T>(
    connection: Channel,
    requests: Array<APIRequest<T>>,
    _timeoutMs?: number,
  ): Promise<void> {
    this.listenTo(connection);

    const maxRequests = 10000;
    let startIdx = 0;
    while (startIdx < requests.length) {
      await this.sendSubRequests(
        connection,
        requests,
        startIdx,
        startIdx + maxRequests,
        _timeoutMs,
      );
      startIdx += maxRequests;
    }
  }

  async sendInSequence<T>(
    connection: Channel,
    requests: Array<APIRequest<T>>,
    _timeoutMs?: number,
  ): Promise<void> {
    this.listenTo(connection);

    for (const request of requests) {
      const data = request.getData();
      if (this.requests.has(request.id)) {
        const oldReq = this.requests.get(request.id)!;
        throw new Error(
          `two requests send with identical id '${request.id}'.\nOld Request: '${oldReq.description()}'\nCurrent Request:'${request.description()}'`,
        );
      }

      this.requests.set(request.id, request);
      const successful = await connection.send(data);
      if (!successful) {
        throw new CommandError(
          `could not send content of multiple requests to channel. Content: '${data}'`,
        );
      }
      await request.promise;
    }
  }
}
