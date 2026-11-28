import assert from 'assert';
import { WasmitoBackendVM } from '../runtimes/wasmito_vm/wasmito_vm';
import {
  callbackMappingToPinInterruptHandler,
  PinInterruptHandler,
  ReadOnlyInterrupt,
  ReadOnlyWasmValue,
  WritableInterrupt,
  WritableWasmValue,
} from './interrupts';
import { GroupHooks, InstrMoment } from './group_hooks';
import { createLogger, Logger } from '../logger/logger';
import { instruction, runAdvicesInstruction } from './util/analyse_instruction';
import { interrupt, runAdvicesInterrupt } from './util/analyse_interrupts';
import { LanguageAdaptor } from '../language_adaptors';
import {
  SourceCFGNode,
  sourceNodeFirstInstruction,
} from '../cfg/source_cfg_node_edge';
import { StateRequest } from '../runtimes/wasmito_vm/requests/inspect_request';
import { WasmModule } from '../webassembly/wasm/wasm_module';
import {
  CallInstruction,
  WasmAddress,
  WasmInstruction,
} from '../webassembly/wasm/wasm_instruction';
import { WasmCode, WasmOpcode } from '../webassembly/wasm/wasm_opcode';
import { WasmState } from '../webassembly/wasm';
import { Hook, SubscriptionContent } from '../hooks/hook';
import { InspectStateHook } from '../hooks/hook_inspect_state';
import { SourceMap } from '../source_mappers/source_map';
import { WASMFunction } from '../webassembly/wasm/wasm_function';
import { isErrorMessage } from '../runtimes/request_msg';
import { APIRequest, HookOnAddrSubContent } from '../runtimes';
import { HookOnErrorSubContent } from '../runtimes/wasmito_vm/requests/hook_on_error';
import {
  AdviceID,
  AdvicesRegistery,
  GroupID,
  HookSite,
} from './util/advices_registery';

export interface AnalysisConfig {
  name: string;
  maxTimeoutMs: number;
}

export class WasmAnalysis {
  public readonly wasm: WasmModule;
  private vm: WasmitoBackendVM;
  private _logger: Logger;
  private maxTimeoutMs: number;
  private _sourceMap?: SourceMap;
  private _adaptor?: LanguageAdaptor;
  private envFuncForPinInterrupt: number;
  private analysisResolved: boolean;
  private analysisResolve: any;
  private timeoutRun: NodeJS.Timeout | undefined;
  private analysisReject: ((reason?: any) => void) | undefined;
  private userOnFinishCB: any;
  private _advices: AdvicesRegistery;
  private deployedOnce: boolean = false;

  private _hookOnErrorAction:
    | InspectStateHook<HookOnErrorSubContent>
    | undefined;

  constructor(
    wasm: WasmModule | SourceMap | LanguageAdaptor,
    vm: WasmitoBackendVM,
    config?: AnalysisConfig,
  ) {
    if (wasm instanceof WasmModule) {
      this.wasm = wasm;
    } else if (wasm instanceof SourceMap) {
      this.wasm = wasm.wasm;
      this._sourceMap = wasm;
    } else {
      this._adaptor = wasm;
      this.wasm = wasm.sourceMap.wasm;
      this._sourceMap = wasm.sourceMap;
    }
    this.vm = vm;
    this._logger = createLogger(config?.name ?? 'WasmAnalyse');
    this.maxTimeoutMs = config?.maxTimeoutMs ?? 30000;
    this.envFuncForPinInterrupt = this.findEnvFuncForPinInterrupt();
    this._advices = new AdvicesRegistery();
    this._advices.registerAdviceInstructionCallback(
      runAdvicesInstruction(
        this._advices,
        this.vm,
        this.maxTimeoutMs,
        this.wasm,
        this.onAdviceFailure.bind(this),
      ),
    );
    this._advices.registerAdviceInterruptCallback(
      runAdvicesInterrupt(this._advices, this.vm, this.maxTimeoutMs),
    );
    this.analysisReject = undefined;
    this.analysisResolved = false;
  }

  private onAdviceFailure(er: any) {
    const errMsg = er instanceof Error ? er.message : `${er}`;
    this.closeWithError(errMsg);
  }

  private findEnvFuncForPinInterrupt(): number {
    for (const func of this.wasm.importFuncs) {
      if (func.fullName.includes('subscribe_interrupt')) return func.id;
    }
    this._logger.debug(`No subscribe env function found in the given module`);
    return -1;
  }

  /*
   * Register a callback to be executed `before` the given `instr` is executed on the VM.
   *
   */
  before(
    instr: WASMFunction | WasmCode.Struct.Func,
    cb:
      | ((
          f: WASMFunction,
          args: ReadOnlyWasmValue[],
          vm: WasmitoBackendVM,
        ) => void)
      | ((
          f: WASMFunction,
          args: ReadOnlyWasmValue[],
          vm: WasmitoBackendVM,
        ) => Promise<void>)
      | ((f: WASMFunction, args: ReadOnlyWasmValue[]) => void)
      | ((f: WASMFunction, args: ReadOnlyWasmValue[]) => Promise<void>)
      | ((vm: WasmitoBackendVM) => void)
      | ((vm: WasmitoBackendVM) => Promise<void>)
      | (() => void)
      | (() => Promise<void>),
  ): AdviceID;
  before<I extends WasmInstruction>(
    instr: I | WasmAddress | WasmOpcode | WasmCode.MultipleOpcode,
    cb:
      | ((instr: I, args: ReadOnlyWasmValue[], vm: WasmitoBackendVM) => void)
      | ((
          instr: I,
          args: ReadOnlyWasmValue[],
          vm: WasmitoBackendVM,
        ) => Promise<void>)
      | ((instr: I, args: ReadOnlyWasmValue[]) => void)
      | ((instr: I, args: ReadOnlyWasmValue[]) => Promise<void>)
      | ((vm: WasmitoBackendVM) => void)
      | ((vm: WasmitoBackendVM) => Promise<void>)
      | (() => void)
      | (() => Promise<void>),
  ): AdviceID;
  before<I extends WasmInstruction>(
    instr:
      | I
      | WasmAddress
      | WasmOpcode
      | WasmCode.MultipleOpcode
      | WasmCode.Struct
      | WASMFunction,
    cb: (...args: any[]) => any,
  ): AdviceID {
    const mutate = false;
    const moment = 'before';
    return instruction<I>(
      this._advices,
      moment,
      instr,
      this.wasm,
      this.maxTimeoutMs,
      cb,
      mutate,
    );
  }

  beforeMut(
    instr: WASMFunction | WasmCode.Struct.Func,
    cb:
      | ((
          f: WASMFunction,
          args: WritableWasmValue[],
          vm: WasmitoBackendVM,
        ) => WritableWasmValue[])
      | ((
          f: WASMFunction,
          args: WritableWasmValue[],
          vm: WasmitoBackendVM,
        ) => Promise<WritableWasmValue[]>)
      | ((f: WASMFunction, args: WritableWasmValue[]) => WritableWasmValue[])
      | ((
          f: WASMFunction,
          args: WritableWasmValue[],
        ) => Promise<WritableWasmValue[]>),
  ): AdviceID;
  beforeMut<I extends WasmInstruction>(
    instr: I | WasmAddress | WasmOpcode | WasmCode.MultipleOpcode,
    cb:
      | ((
          instr: I,
          args: WritableWasmValue[],
          vm: WasmitoBackendVM,
        ) => WritableWasmValue[])
      | ((
          instr: I,
          args: WritableWasmValue[],
          vm: WasmitoBackendVM,
        ) => Promise<WritableWasmValue[]>)
      | ((instr: I, args: WritableWasmValue[]) => WritableWasmValue[])
      | ((instr: I, args: WritableWasmValue[]) => Promise<WritableWasmValue[]>),
  ): AdviceID;
  beforeMut<I extends WasmInstruction>(
    instr:
      | I
      | WasmAddress
      | WasmOpcode
      | WasmCode.MultipleOpcode
      | WasmCode.Struct
      | WASMFunction,
    cb: (...args: any[]) => any,
  ): AdviceID {
    const mutate = true;
    const moment = 'before';
    return instruction<I>(
      this._advices,
      moment,
      instr,
      this.wasm,
      this.maxTimeoutMs,
      cb,
      mutate,
    );
  }

  after(
    instr: WASMFunction | WasmCode.Struct.Func,
    cb:
      | ((
          f: WASMFunction,
          result: ReadOnlyWasmValue | undefined,
          vm: WasmitoBackendVM,
        ) => void)
      | ((
          f: WASMFunction,
          result: ReadOnlyWasmValue | undefined,
          vm: WasmitoBackendVM,
        ) => Promise<void>)
      | ((f: WASMFunction, result: ReadOnlyWasmValue | undefined) => void)
      | ((
          f: WASMFunction,
          result: ReadOnlyWasmValue | undefined,
        ) => Promise<void>)
      | ((vm: WasmitoBackendVM) => void)
      | ((vm: WasmitoBackendVM) => Promise<void>)
      | (() => void)
      | (() => Promise<void>),
  ): AdviceID;
  after<I extends WasmInstruction>(
    instr: I | WasmAddress | WasmOpcode | WasmCode.MultipleOpcode,
    cb:
      | ((
          instr: I,
          result: ReadOnlyWasmValue | undefined,
          vm: WasmitoBackendVM,
        ) => void)
      | ((
          instr: I,
          result: ReadOnlyWasmValue | undefined,
          vm: WasmitoBackendVM,
        ) => Promise<void>)
      | ((instr: I, result: ReadOnlyWasmValue | undefined) => void)
      | ((instr: I, result: ReadOnlyWasmValue | undefined) => Promise<void>)
      | ((vm: WasmitoBackendVM) => void)
      | ((vm: WasmitoBackendVM) => Promise<void>)
      | (() => void)
      | (() => Promise<void>),
  ): AdviceID;
  after<I extends WasmInstruction>(
    instr:
      | I
      | WasmAddress
      | WasmOpcode
      | WasmCode.MultipleOpcode
      | WasmCode.Struct
      | WASMFunction,
    cb: (...args: any[]) => any,
  ): AdviceID {
    const mutate = false;
    const moment = 'after';
    return instruction<I>(
      this._advices,
      moment,
      instr,
      this.wasm,
      this.maxTimeoutMs,
      cb,
      mutate,
    );
  }

  afterMut(
    instr: WASMFunction | WasmCode.Struct.Func,
    cb:
      | ((
          f: WASMFunction,
          result: WritableWasmValue | undefined,
          vm: WasmitoBackendVM,
        ) => WritableWasmValue | undefined)
      | ((
          f: WASMFunction,
          result: WritableWasmValue | undefined,
          vm: WasmitoBackendVM,
        ) => Promise<WritableWasmValue | undefined>)
      | ((
          f: WASMFunction,
          result: WritableWasmValue | undefined,
        ) => WritableWasmValue | undefined)
      | ((
          f: WASMFunction,
          result: WritableWasmValue | undefined,
        ) => Promise<WritableWasmValue | undefined>),
  ): AdviceID;
  afterMut<I extends WasmInstruction>(
    instr: I | WasmAddress | WasmOpcode | WasmCode.MultipleOpcode,
    cb:
      | ((
          instr: I,
          result: WritableWasmValue | undefined,
          vm: WasmitoBackendVM,
        ) => WritableWasmValue | undefined)
      | ((
          instr: I,
          result: WritableWasmValue | undefined,
          vm: WasmitoBackendVM,
        ) => Promise<WritableWasmValue | undefined>)
      | ((
          instr: I,
          result: WritableWasmValue | undefined,
        ) => WritableWasmValue | undefined)
      | ((
          instr: I,
          result: WritableWasmValue | undefined,
        ) => Promise<WritableWasmValue | undefined>),
  ): AdviceID;
  afterMut<I extends WasmInstruction>(
    instr:
      | I
      | WasmAddress
      | WasmOpcode
      | WasmCode.MultipleOpcode
      | WasmCode.Struct
      | WASMFunction,
    cb: (...args: any[]) => any,
  ): AdviceID {
    const mutate = true;
    const moment = 'after';
    return instruction<I>(
      this._advices,
      moment,
      instr,
      this.wasm,
      this.maxTimeoutMs,
      cb,
      mutate,
    );
  }

  /*
   * Register a callback that runs `around` (i.e. instead of) the given
   * `instr`. The VM pauses right before `instr` executes and calls `cb` with
   * the arguments `instr` would consume. The value returned by `cb` becomes
   * the result of `instr` (return `undefined` when `instr` produces no
   * result). The original `instr` is skipped: the VM pops its arguments,
   * pushes the returned value and continues with the code that follows:
   *  - a WASMFunction (or `WasmCode.Struct.Func`): the function immediately
   *    returns the value to its caller, its body is not executed.
   *  - a block, loop or if (or their `WasmCode.Struct.*`): the whole
   *    structure is skipped up to its matching `end`.
   *  - any other instruction: execution continues with the next instruction.
   *
   * `else` and `end` cannot be replaced. When several `around` callbacks are
   * registered on the same instruction, they all run and the last value
   * returned (ignoring `undefined`) is used.
   */
  around(
    instr: WASMFunction | WasmCode.Struct.Func,
    cb:
      | ((
          f: WASMFunction,
          args: WritableWasmValue[],
          vm: WasmitoBackendVM,
        ) => WritableWasmValue | undefined | void)
      | ((
          f: WASMFunction,
          args: WritableWasmValue[],
          vm: WasmitoBackendVM,
        ) => Promise<WritableWasmValue | undefined | void>)
      | ((
          f: WASMFunction,
          args: WritableWasmValue[],
        ) => WritableWasmValue | undefined | void)
      | ((
          f: WASMFunction,
          args: WritableWasmValue[],
        ) => Promise<WritableWasmValue | undefined | void>)
      | ((vm: WasmitoBackendVM) => WritableWasmValue | undefined | void)
      | ((
          vm: WasmitoBackendVM,
        ) => Promise<WritableWasmValue | undefined | void>)
      | (() => WritableWasmValue | undefined | void)
      | (() => Promise<WritableWasmValue | undefined | void>),
  ): AdviceID;
  around<I extends WasmInstruction>(
    instr:
      | I
      | WasmAddress
      | WasmOpcode
      | WasmCode.MultipleOpcode
      | WasmCode.Struct.Block
      | WasmCode.Struct.Loop
      | WasmCode.Struct.If,
    cb:
      | ((
          instr: I,
          args: WritableWasmValue[],
          vm: WasmitoBackendVM,
        ) => WritableWasmValue | undefined | void)
      | ((
          instr: I,
          args: WritableWasmValue[],
          vm: WasmitoBackendVM,
        ) => Promise<WritableWasmValue | undefined | void>)
      | ((
          instr: I,
          args: WritableWasmValue[],
        ) => WritableWasmValue | undefined | void)
      | ((
          instr: I,
          args: WritableWasmValue[],
        ) => Promise<WritableWasmValue | undefined | void>)
      | ((vm: WasmitoBackendVM) => WritableWasmValue | undefined | void)
      | ((
          vm: WasmitoBackendVM,
        ) => Promise<WritableWasmValue | undefined | void>)
      | (() => WritableWasmValue | undefined | void)
      | (() => Promise<WritableWasmValue | undefined | void>),
  ): AdviceID;
  around<I extends WasmInstruction>(
    instr:
      | I
      | WasmAddress
      | WasmOpcode
      | WasmCode.MultipleOpcode
      | WasmCode.Struct
      | WASMFunction,
    cb: (...args: any[]) => any,
  ): AdviceID {
    // around always pauses the VM: the result has to be handed back before
    // execution can continue
    const mutate = true;
    const moment = 'around';
    return instruction<I>(
      this._advices,
      moment,
      instr,
      this.wasm,
      this.maxTimeoutMs,
      cb,
      mutate,
    );
  }

  async close() {
    await this.vm.close();
  }

  onNewInterrupt(
    cb:
      | ((ev: ReadOnlyInterrupt, vm: WasmitoBackendVM) => void)
      | ((ev: ReadOnlyInterrupt, vm: WasmitoBackendVM) => Promise<void>)
      | ((ev: ReadOnlyInterrupt) => void)
      | ((ev: ReadOnlyInterrupt) => Promise<void>)
      | (() => void)
      | (() => Promise<void>),
  ): this {
    const mutate = false;
    const groupType = 'onNewInterrupt';
    interrupt(this._advices, groupType, mutate, cb, this.maxTimeoutMs);
    return this;
  }

  onNewInterruptMut(
    cb:
      | ((ev: WritableInterrupt, vm: WasmitoBackendVM) => WritableInterrupt)
      | ((
          ev: WritableInterrupt,
          vm: WasmitoBackendVM,
        ) => Promise<WritableInterrupt>)
      | ((ev: WritableInterrupt) => WritableInterrupt)
      | ((ev: WritableInterrupt) => Promise<WritableInterrupt>)
      | (() => void)
      | (() => Promise<void>),
  ): this {
    const mutate = true;
    const groupType = 'onNewInterrupt';
    interrupt(this._advices, groupType, mutate, cb, this.maxTimeoutMs);
    return this;
  }

  beforeHandlingInterrupt(
    cb:
      | ((ev: ReadOnlyInterrupt, vm: WasmitoBackendVM) => void)
      | ((ev: ReadOnlyInterrupt, vm: WasmitoBackendVM) => Promise<void>)
      | ((ev: ReadOnlyInterrupt) => void)
      | ((ev: ReadOnlyInterrupt) => Promise<void>)
      | (() => void)
      | (() => Promise<void>),
  ): this {
    const mutate = false;
    const groupType = 'beforeInterruptHandled';
    interrupt(this._advices, groupType, mutate, cb, this.maxTimeoutMs);
    return this;
  }

  beforeHandlingInterruptMut(
    cb:
      | ((ev: WritableInterrupt, vm: WasmitoBackendVM) => WritableInterrupt)
      | ((
          ev: WritableInterrupt,
          vm: WasmitoBackendVM,
        ) => Promise<WritableInterrupt>)
      | ((ev: WritableInterrupt) => WritableInterrupt)
      | ((ev: WritableInterrupt) => Promise<WritableInterrupt>)
      | (() => Promise<void>)
      | (() => void),
  ): this {
    const mutate = true;
    const groupType = 'beforeInterruptHandled';
    interrupt(this._advices, groupType, mutate, cb, this.maxTimeoutMs);
    return this;
  }

  afterHandlingInterrupt(
    cb:
      | ((ev: ReadOnlyInterrupt) => void)
      | ((ev: ReadOnlyInterrupt) => Promise<void>)
      | ((ev: ReadOnlyInterrupt, vm: WasmitoBackendVM) => void)
      | ((ev: ReadOnlyInterrupt, vm: WasmitoBackendVM) => Promise<void>)
      | (() => void)
      | (() => Promise<void>),
  ): this {
    const mutate = false;
    const groupType = 'afterHandlingInterrupt';
    interrupt(this._advices, groupType, mutate, cb, this.maxTimeoutMs);
    return this;
  }

  onPinInterruptHandlerUpdateMut(
    cb:
      | ((handlers: PinInterruptHandler[], vm: WasmitoBackendVM) => void)
      | ((
          handlers: PinInterruptHandler[],
          vm: WasmitoBackendVM,
        ) => Promise<void>),
  ): boolean {
    const calls = this.wasm.getCallInstructions(this.envFuncForPinInterrupt);
    for (const call of calls)
      this.afterMut(call, this.askInterruptHandlers(cb));
    return calls.length > 0;
  }

  private askInterruptHandlers(
    cb:
      | ((handlers: PinInterruptHandler[], vm: WasmitoBackendVM) => void)
      | ((
          handlers: PinInterruptHandler[],
          vm: WasmitoBackendVM,
        ) => Promise<void>),
  ) {
    return async (
      _c: CallInstruction,
      _r: WritableWasmValue | undefined,
      vm: WasmitoBackendVM,
    ): Promise<WritableWasmValue | undefined> => {
      const state = new StateRequest();
      state.includeCallbackMappings();
      state.includeTable();
      const s = await vm.inspect(state);
      const tbl = s.table;
      assert(tbl !== undefined);
      const handlers = s.callbackMappings.map((cbm) => {
        return callbackMappingToPinInterruptHandler(this.wasm, tbl, cbm);
      });
      await cb(handlers, vm);
      return _r;
    };
  }

  onNodeEntry(
    node: SourceCFGNode,
    cb: (
      n: SourceCFGNode,
      instr: WasmInstruction,
      args: ReadOnlyWasmValue[],
      vm: WasmitoBackendVM,
    ) => void,
  ): GroupHooks;
  onNodeEntry(
    node: SourceCFGNode,
    cb: (
      n: SourceCFGNode,
      instr: WasmInstruction,
      args: ReadOnlyWasmValue[],
    ) => void,
  ): GroupHooks;
  onNodeEntry(
    node: SourceCFGNode,
    cb: (n: SourceCFGNode, instr: WasmInstruction) => void,
  ): GroupHooks;
  onNodeEntry(
    node: SourceCFGNode,
    cb: (vm: WasmitoBackendVM) => void,
  ): GroupHooks;
  onNodeEntry(node: SourceCFGNode, cb: () => void): GroupHooks;
  onNodeEntry(node: SourceCFGNode, cb: (...args: any[]) => any): GroupHooks {
    // TODO fix incomingEdges
    // const reachableInstrs = node.incomingEdges.map(SourceCFGEdgeToInstruction);
    const reachableInstrs = [sourceNodeFirstInstruction(node)];
    assert(reachableInstrs.length > 0);
    const moment = 'before';
    const g = new GroupHooks(moment);
    for (const i of reachableInstrs) {
      const [actions, actionToSubscribe] = createActionsNode(i, cb.length);
      const newCB = createCallbackNode(node, this.vm, this.wasm, i, moment, cb);
      actionToSubscribe.subscribe(newCB);
      g.addInstructionActions(i, actions);
    }
    throw new Error('TODO');
    // const gh = this.addGroup(g);
    // assert(gh !== undefined, 'failed to hook upon `onNodeEntry`');
    // return gh;
  }

  onError(
    cb:
      | ((i: WasmInstruction | undefined, errorMsg: string) => void)
      | ((i: WasmInstruction | undefined, errorMsg: string) => Promise<void>),
  ): this {
    const inspectAction = new InspectStateHook<HookOnErrorSubContent>();
    inspectAction.includePC().includeException();
    inspectAction.subscribe(
      (sub: SubscriptionContent<HookOnErrorSubContent, WasmState>) => {
        const wasmState = sub.sub;
        let instr: WasmInstruction | undefined;
        if (wasmState.pc !== undefined) {
          instr = this.wasm.getInstruction(wasmState.pc);
        }
        assert(
          wasmState.exception !== undefined && wasmState.exception !== '',
          'No exception send by VM',
        );
        cb(instr, wasmState.exception);
        this.logVMError(instr, wasmState.exception);
      },
    );

    this._hookOnErrorAction = inspectAction;
    return this;
  }

  aroundFunction(_cb: (...args: any[]) => any): GroupHooks {
    // async function aroundDigitalWrite(
    //   wasm: WasmModule,
    //   vmConnection: WasmitoBackendVM,
    // ): Promise<void> {
    //   // BUG
    //   // (;@48    ;)  (import "env" "chip_digital_write" (func $src/arduino/chip_digital_write (;1;) (type $#type0)))
    //   const digitalWrite = wasm.getFunction(1);
    //   assert(digitalWrite !== undefined);
    //   await aroundFunction(digitalWrite, vmConnection);
    // }
    throw new Error('TODO');
  }

  /*
   * Installs the hooks on the VM for all the advices registered since the
   * previous call to `deploy` (or since the creation of the analysis). An
   * advice only runs once it is deployed. `deploy` can be called again at
   * any time (e.g. from within an advice while the analysis runs) to deploy
   * advices registered afterwards.
   *
   * Returns the id of the group of advices that got deployed, which can be
   * used to remove all of them at once (see `removeGroup`).
   */
  async deploy(): Promise<GroupID>;
  async deploy(timeoutMs: number): Promise<GroupID>;
  async deploy(deployInBulk: boolean): Promise<GroupID>;
  async deploy(deployInBulk: boolean, timeoutMs: number): Promise<GroupID>;
  async deploy(...args: any[]): Promise<GroupID> {
    const firstDeploy = !this.deployedOnce;
    this.deployedOnce = true;
    if (firstDeploy) this.onFinish(); // TODO find a way to put as last

    let deployInBulk: boolean = true;
    let timeoutMs: number | undefined = undefined;
    switch (args.length) {
      case 2:
        deployInBulk = args[0];
        timeoutMs = args[1];
        break;
      case 1:
        if (typeof args[0] === 'boolean') {
          deployInBulk = args[0];
        } else if (typeof args[0] === 'number') {
          timeoutMs = args[0];
        }
        break;
    }
    const { group, sites } = this._advices.commitPending();
    await this.syncHooks(sites, deployInBulk, timeoutMs);
    await this.deployRequests(
      this._advices.takePendingInterruptRequests(),
      deployInBulk,
      timeoutMs,
    );

    if (firstDeploy) {
      if (this._hookOnErrorAction === undefined) {
        this.onError(this.logVMError.bind(this));
      }
      await this.deployOnError();
    }
    return group;
  }

  private async deployOnError() {
    assert(
      this._hookOnErrorAction !== undefined,
      'No hook registered for on error',
    );
    const s = await this.vm.addHookOnError(this._hookOnErrorAction);
    if (!s) throw new Error(`Failed to register hook On error`);
  }

  private logVMError(i: WasmInstruction | undefined, exception: string): void {
    const errMsg =
      i !== undefined
        ? `error occurred in VM at instr=${i?.name} addr=${i?.startAddress}:${exception}`
        : `error occurred in VM:${exception}`;
    this.closeWithError(errMsg);
  }

  private closeWithError(exception: string): void {
    this._logger.error(exception);
    if (this.analysisReject !== undefined) {
      this.analysisReject(exception);
      this.analysisResolved = true;
    }
    if (this.timeoutRun !== undefined) {
      this.timeoutRun.close();
    }
    this.vm.close();
  }

  /*
   * Removes the advice with id `id` (as returned by `before`, `after`,
   * `around` and their `Mut` variants). When the advice is deployed, the VM
   * stops intercepting the instructions that no other advice hooks.
   * Other advices registered on the same instructions keep running.
   *
   * Returns false when there is no advice with that id or when it was
   * already removed.
   *
   * Removing an advice from within an `around` advice on the same
   * instruction is applied on the VM once that instruction got replaced.
   */
  async removeAdvice(id: AdviceID): Promise<boolean> {
    const sites = this._advices.removeAdvice(id);
    if (sites === undefined) return false;
    await this.syncHooks(sites);
    return true;
  }

  /*
   * Removes all the advices deployed by the call to `deploy` that returned
   * `group`. Returns false when no such group exists.
   */
  async removeGroup(group: GroupID): Promise<boolean> {
    const sites = this._advices.removeGroup(group);
    if (sites === undefined) return false;
    await this.syncHooks(sites);
    return true;
  }

  /*
   * Removes every advice registered by the analysis.
   */
  async remove(): Promise<void> {
    await this.syncHooks(this._advices.removeAll());
  }

  /*
   * The ids of the advices deployed by the call to `deploy` that returned
   * `group` (including the advices that got removed since).
   */
  advicesOfGroup(group: GroupID): AdviceID[] | undefined {
    return this._advices.adviceIdsOf(group);
  }

  /*
   * The group the advice `id` got deployed in, undefined when not yet
   * deployed.
   */
  groupOf(id: AdviceID): GroupID | undefined {
    return this._advices.groupOf(id);
  }

  isRemoved(id: AdviceID): boolean {
    return this._advices.isRemoved(id);
  }

  /*
   * Updates the hooks on the VM for `sites`.
   *
   * When called while a hit is being handled (i.e. from within an advice),
   * the requests are sent but their acks are not awaited: the VM may not be
   * paused and may finish the program before handling them, in which case it
   * never acks. This is safe since the advices themselves are updated
   * immediately, and the requests are sent before the VM gets resumed by
   * the advice that is running.
   */
  private async syncHooks(
    sites: HookSite[],
    inBulk: boolean = true,
    timeoutPerRequestMs?: number,
  ): Promise<void> {
    if (this._advices.handlingHit) {
      this._advices
        .syncSites(this.vm, sites, inBulk, timeoutPerRequestMs)
        .catch((e) => {
          if (!this.vm.isClosed()) this.onAdviceFailure(e);
        });
      return;
    }
    try {
      await this._advices.syncSites(
        this.vm,
        sites,
        inBulk,
        timeoutPerRequestMs,
      );
    } catch (e) {
      const msg = `Failed to update hooks on the VM: ${e instanceof Error ? e.message : e}`;
      this._logger.error(msg);
      throw new Error(msg);
    }
  }

  private async deployRequests(
    reqs: APIRequest<any>[],
    inBulk: boolean,
    timeoutPerRequestMs?: number,
  ): Promise<void> {
    if (reqs.length === 0) return;
    await this.vm.sendRequests(reqs, inBulk, timeoutPerRequestMs);
    for (const req of reqs) {
      const response = req.responseMessage;
      if (isErrorMessage(response)) {
        const msg = `Failed to register hook '${req.description()}'. Reason: ${response.error_msg} (error code ${response.error_code}))`;
        this._logger.error(msg);
        throw new Error(msg);
      }
    }
    return;
  }

  async run<T>(onComplete: (() => Promise<T>) | (() => T)): Promise<T>;
  async run<T>(
    onComplete:
      | (() => Promise<T>)
      | (() => T)
      | ((vm: WasmitoBackendVM) => Promise<T>)
      | ((vm: WasmitoBackendVM) => T),
    timeoutMs: number,
  ): Promise<T>;
  async run(timeoutMs: number): Promise<void>;
  async run(): Promise<void>;
  async run(...args: any[]): Promise<void> {
    let timeoutMs: number | undefined;
    // eslint-disable-next-line no-async-promise-executor
    return new Promise(async (resolve, reject) => {
      switch (args.length) {
        case 0:
          break;
        case 1:
          if (typeof args[0] === 'number') {
            timeoutMs = args[0];
          } else if (typeof args[0] === 'function') {
            this.userOnFinishCB = args[0];
          } else {
            throw new Error(`invalid arguments`);
          }
          break;
        default:
          if (typeof args[0] !== 'function' || typeof args[1] !== 'number') {
            throw new Error(`invalid arguments`);
          }
          this.userOnFinishCB = args[0];
          timeoutMs = args[1];
          break;
      }
      this.analysisResolve = resolve;
      this.analysisReject = reject;
      if (timeoutMs !== undefined) {
        this.timeoutRun = setTimeout(() => {
          if (!this.analysisResolved) {
            this.analysisReject!(`timeout after ${timeoutMs} ms`);
            this.vm.close();
          }
        }, timeoutMs);
      }

      await this.vm.run(timeoutMs);
    });
  }

  private onFinish(): void {
    const mainFunc = this.wasm.getMainFunction();
    const internal = true; // the user cannot remove it
    const cb = async (vm: WasmitoBackendVM) => {
      let v = undefined;
      if (this.userOnFinishCB !== undefined) v = await this.userOnFinishCB(vm);
      await vm.close();
      this.analysisResolve(v);
      this.analysisResolved = true;
      if (this.timeoutRun !== undefined) {
        this.timeoutRun.close();
      }
    };
    instruction(
      this._advices,
      'after',
      mainFunc,
      this.wasm,
      this.maxTimeoutMs,
      cb,
      false,
      internal,
    );
  }
}

function createActionsNode(
  instr: WasmInstruction,
  cbNrOfArgs: number,
): [Hook[], InspectStateHook<HookOnAddrSubContent>] {
  const hooks: Hook[] = [];
  const inspectAction = new InspectStateHook<HookOnAddrSubContent>(
    new StateRequest(),
  );
  inspectAction.includePC();
  switch (cbNrOfArgs) {
    case 0:
    case 1:
    case 2:
      break;
    case 3:
    case 4:
      if (instr.signature.nrArgs > 0) {
        inspectAction.includeStack();
      }
      break;
    default:
      throw new Error(
        `Callback has not the right type signature. Given nr of arguments ${cbNrOfArgs}. Expected at most 5`,
      );
  }
  hooks.push(inspectAction);
  return [hooks, inspectAction];
}

function createCallbackNode(
  _node: SourceCFGNode,
  _vm: WasmitoBackendVM,
  _mod: WasmModule,
  _instr: WasmInstruction,
  _moment: InstrMoment,
  _cb: (...args: any[]) => any,
): (s: SubscriptionContent<HookOnAddrSubContent, WasmState>) => void {
  throw new Error();
  // switch (cb.length) {
  //   case 0:
  //   case 1:
  //     return createCallbackNoArgs(vm, instr, moment, cb);
  //   case 2:
  //     return callbackArgs(node, mod, instr, false, vm, cb);
  //   case 3:
  //   case 4:
  //     return callbackArgs(node, mod, instr, true, vm, cb);
  //   default:
  //     throw new Error(`Callback has incorrect number of arguments`);
  // }
}

// function callbackArgs(
//   node: SourceCFGNode,
//   mod: WasmModule,
//   instr: WasmInstruction,
//   includeInstrArgs: boolean,
//   vm: WasmitoBackendVM,
//   cb: (...args: any[]) => any,
// ): (s: WasmState) => void {
//   return (s: WasmState) => {
//     assertFatalHookError(s.pc !== undefined, 'pc is empty');
//     const i = mod.getInstruction(s.pc);
//     assertFatalHookError(
//       i !== undefined,
//       `No instruction found for address ${s.pc}`,
//     );

//     assertFatalHookError(
//       i.signature.nrArgs === instr.signature.nrArgs,
//       `mismatch between expect args of instr ${i.name} and ${instr.name}`,
//     );

//     let args: WritableWasmValue[] | ReadOnlyWasmValue[] = [];
//     if (includeInstrArgs && i.signature.nrArgs > 0) {
//       assertFatalHookError(
//         s.stack !== undefined,
//         'VM failed to provide the stack needed to construct args',
//       );
//       assertFatalHookError(
//         s.stack.length >= i.signature.nrArgs,
//         `Stack is expected to have #${i.signature.nrArgs} values but has ${s.stack.length} to reconstruct args for '${i.name}' inst at addr ${i.startAddress}`,
//       );

//       const vals = s.stack.slice(-i.signature.nrArgs);
//       args = vals.map((v) => new ReadOnlyWasmValue(v));
//     }

//     const newArgs = cb(node, i, args, vm);
//     assertFatalHookError(
//       newArgs === undefined,
//       `Registered callback should not return any value as no update is expected`,
//     );
//   };
// }
// private async deployOnInterrupt(
//   reqs: HookOnEventRequest[],
//   deployInBulk: boolean,
//   timeoutMs?: number,
// ): Promise<void> {
// for (let idx = 0; idx < gps.length; idx++) {
//   this._logger.debug(
//     `Deploying Interrupt Group #${idx + 1} out of #${gps.length}`,
//   );
//   await this.deployOnInterrupts(gps[idx], timeoutMs);
// }
// return;
// }
// private async deployOnInterrupts(
//   g: GroupHooks,
//   timeoutMs?: number,
// ): Promise<void> {
//   let cb;
//   switch (g.mode) {
//     case 'onNewInterrupt':
//       cb = this.vm.addHookOnNewEvent.bind(this.vm);
//       break;
//     case 'beforeInterruptHandled':
//       cb = this.vm.addHookOnEventHandling.bind(this.vm);
//       break;
//     // case 'afterHandlingInterrupt':
//     default:
//       throw new Error(`unsupported moment ${g.mode}`);
//   }
//   for (const a of g.actions) {
//     const success = await cb(a, timeoutMs);
//     if (!success) {
//       throw new Error(
//         `failed to add action '${a.description()}' onNewInterrupt`,
//       );
//     }
//   }
// }
