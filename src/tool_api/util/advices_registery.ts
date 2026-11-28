import assert from 'assert';
import { EventInspectHook } from '../../hooks/hook_event';
import { InspectStateHook } from '../../hooks/hook_inspect_state';
import { PauseVMHook } from '../../hooks/hook_run_pause';
import {
  HookOnEventContent,
  HookOnEventMoment,
  HookOnEventRequest,
} from '../../runtimes/wasmito_vm/requests/hook_on_event_request';
import {
  HookOnAddrSubContent,
  HookOnWasmAddrMoment,
  HookOnWasmAddrRequest,
} from '../../runtimes/wasmito_vm/requests/hook_on_wasm_addr_request';
import { assertFatalHookError, SubscriptionContent } from '../../hooks/hook';
import { WASM, WasmState } from '../../webassembly/wasm';
import { WasmInstruction } from '../../webassembly/wasm/wasm_instruction';
import { WasmModule } from '../../webassembly/wasm/wasm_module';
import { WASMFunction } from '../../webassembly/wasm/wasm_function';
import { WasmType } from '../../webassembly/wasm/opcode_type';
import { InspectableState } from '../../runtimes/wasmito_vm/requests/inspect_request';
import { WasmitoBackendVM } from '../../runtimes/wasmito_vm/wasmito_vm';
import {
  ReadOnlyInterrupt,
  ReadOnlyWasmValue,
  WritableInterrupt,
  WritableWasmValue,
} from '../interrupts';
import { Mutex } from './mutex';

export type AdviceBefore<I extends WasmInstruction> =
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
  | ((instr: I, args: WritableWasmValue[]) => Promise<WritableWasmValue[]>)
  | ((instr: I, args: ReadOnlyWasmValue[], vm: WasmitoBackendVM) => void)
  | ((
      instr: I,
      args: ReadOnlyWasmValue[],
      vm: WasmitoBackendVM,
    ) => Promise<void>)
  | ((instr: I, args: ReadOnlyWasmValue[]) => void)
  | ((instr: I, args: ReadOnlyWasmValue[]) => Promise<void>);

export type AdviceNoArgs = (() => void) | (() => Promise<void>);
export type AdviceVMArg =
  | ((vm: WasmitoBackendVM) => void)
  | ((vm: WasmitoBackendVM) => Promise<void>);
export type AdviceAfter<I extends WasmInstruction> =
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
  | ((
      instr: I,
      result: WritableWasmValue | undefined,
    ) => WritableWasmValue | undefined)
  | ((
      instr: I,
      result: WritableWasmValue | undefined,
    ) => Promise<WritableWasmValue | undefined>);

export type AdviceAroundResult =
  | WritableWasmValue
  | undefined
  | void
  | Promise<WritableWasmValue | undefined | void>;

export type AdviceAround<I extends WasmInstruction> =
  | ((
      instr: I,
      args: WritableWasmValue[],
      vm: WasmitoBackendVM,
    ) => AdviceAroundResult)
  | ((instr: I, args: WritableWasmValue[]) => AdviceAroundResult)
  | ((vm: WasmitoBackendVM) => AdviceAroundResult)
  | (() => AdviceAroundResult);

export type Advice<I extends WasmInstruction> =
  | AdviceBefore<I>
  | AdviceAfter<I>
  | AdviceAround<I>
  | AdviceNoArgs
  | AdviceVMArg;

export function isNoArgAdvice<I extends WasmInstruction>(
  advice: Advice<I> | AdviceInterrupt,
): advice is AdviceNoArgs {
  return advice.length === 0;
}

export function isVMArgAdvice<I extends WasmInstruction>(
  advice: Advice<I>,
): advice is AdviceVMArg {
  return advice.length === 1;
}

/*
 * Identifier of an advice registered via `before`, `after`, `around` (or
 * their `Mut` variant). A single advice may hook several Wasm addresses
 * (e.g. `before(WasmCode.GlobalGet, cb)` hooks every `global.get`).
 */
export type AdviceID = number;

/*
 * Identifier of the group of advices that got deployed by a single call to
 * `deploy`.
 */
export type GroupID = number;

export interface AdviceEntry {
  advice: Advice<WasmInstruction>;
  mutate: boolean;
  reportAddr: number;
  // the advice this entry belongs to
  adviceId: AdviceID;
  // whether the VM needs to report the stack for this entry
  needsStack: boolean;
  // an entry only runs once it got deployed and as long as it is not removed
  deployed: boolean;
  removed: boolean;
  // sequence number of the first site deployment that covers this entry.
  // Hits reported by an older deployment of the site do not run the entry.
  sinceSeq: number;
}
type AdviceArray = AdviceEntry[];

/*
 * The configuration of the hooks installed on the VM for a single
 * (moment, address) pair. The VM only allows removing all the hooks of an
 * address at once for a given moment, so a site is always (re)installed or
 * removed as a whole.
 */
export interface SiteConfig {
  stack: boolean;
  pause: boolean;
}

export interface SiteDeployment extends SiteConfig {
  readonly seq: number;
  readonly requests: HookOnWasmAddrRequest[];
}

/*
 * All the advices registered on a single Wasm address for a given moment.
 */
export class HookSite {
  entries: AdviceArray = [];
  // what is currently installed on the VM for this site (if anything)
  vm: SiteDeployment | undefined = undefined;
  readonly moment: HookOnWasmAddrMoment;
  readonly addr: number;

  constructor(moment: HookOnWasmAddrMoment, addr: number) {
    this.moment = moment;
    this.addr = addr;
  }

  get key(): string {
    return siteKey(this.moment, this.addr);
  }

  /*
   * Entries that should run upon a hit reported by deployment `seq`.
   */
  activeEntries(seq?: number): AdviceArray {
    return this.entries.filter(
      (e) =>
        e.deployed && !e.removed && (seq === undefined || e.sinceSeq <= seq),
    );
  }

  /*
   * The configuration the VM should have for the given entries, undefined
   * when no hook is needed at all.
   */
  static configFor(entries: AdviceArray): SiteConfig | undefined {
    if (entries.length === 0) return undefined;
    return {
      stack: entries.some((e) => e.needsStack),
      pause: entries.some((e) => e.mutate),
    };
  }

  get desiredConfig(): SiteConfig | undefined {
    return HookSite.configFor(this.activeEntries());
  }
}

function siteKey(moment: HookOnWasmAddrMoment, addr: number): string {
  return `${moment}:${addr}`;
}

function sameConfig(
  a: SiteConfig | undefined,
  b: SiteConfig | undefined,
): boolean {
  if (a === undefined || b === undefined) return a === b;
  return a.stack === b.stack && a.pause === b.pause;
}

interface AdviceRecord {
  readonly id: AdviceID;
  readonly entries: AdviceArray;
  readonly sites: Set<HookSite>;
  // internal advices (e.g. the one detecting the end of the analysis) are
  // never part of a group and cannot be removed by the user
  readonly internal: boolean;
  group: GroupID | undefined;
  removed: boolean;
}

export interface InstructionHookTarget {
  hookAddr: number;
  reportAddr: number;
}

/*
 * A `reportAddr` is normally the (non-negative) address of the instruction that
 * should be reported to the user's advice callback. Some hook targets, however,
 * report a whole `WASMFunction` rather than a specific instruction (e.g. a hook
 * registered on a `WASMFunction` reports the function itself, together with the
 * stack arguments/results derived from its own signature). Such targets encode
 * the function's id as a negative `reportAddr` so that regular instruction
 * addresses (always >= 0) and function identifiers never collide.
 */
export function encodeFunctionReportAddr(funcId: number): number {
  return -(funcId + 1);
}

export function decodeFunctionReportAddr(reportAddr: number): number {
  return -(reportAddr + 1);
}

export function isFunctionReportAddr(reportAddr: number): boolean {
  return reportAddr < 0;
}

export function resolveReportTarget(
  wasm: WasmModule,
  reportAddr: number,
): WasmInstruction | WASMFunction {
  if (isFunctionReportAddr(reportAddr)) {
    const funcId = decodeFunctionReportAddr(reportAddr);
    const f = wasm.getFunction(funcId);
    assertFatalHookError(
      f !== undefined,
      `no function found with id ${funcId}`,
    );
    return f;
  }
  const i = wasm.getInstruction(reportAddr);
  assertFatalHookError(
    i !== undefined,
    `no instruction found for report address ${reportAddr}`,
  );
  return i;
}

export function signatureOf(target: WasmInstruction | WASMFunction): WasmType {
  return target instanceof WASMFunction ? target.type : target.signature;
}

export type AdviceOnNewInterrupt =
  | ((ev: ReadOnlyInterrupt, vm: WasmitoBackendVM) => void)
  | ((ev: ReadOnlyInterrupt, vm: WasmitoBackendVM) => Promise<void>)
  | ((ev: ReadOnlyInterrupt) => void)
  | ((ev: ReadOnlyInterrupt) => Promise<void>)
  | AdviceNoArgs;

export type AdviceOnNewInterruptMut =
  | ((ev: WritableInterrupt, vm: WasmitoBackendVM) => WritableInterrupt)
  | ((
      ev: WritableInterrupt,
      vm: WasmitoBackendVM,
    ) => Promise<WritableInterrupt>)
  | ((ev: WritableInterrupt) => WritableInterrupt)
  | ((ev: WritableInterrupt) => Promise<WritableInterrupt>)
  | AdviceNoArgs;

export type AdviceBeforeHandlingInterrupt =
  | ((ev: ReadOnlyInterrupt, vm: WasmitoBackendVM) => void)
  | ((ev: ReadOnlyInterrupt, vm: WasmitoBackendVM) => Promise<void>)
  | ((ev: ReadOnlyInterrupt) => void)
  | ((ev: ReadOnlyInterrupt) => Promise<void>)
  | AdviceNoArgs;

export type AdviceBeforeHandlingInterruptMut =
  | ((ev: WritableInterrupt, vm: WasmitoBackendVM) => WritableInterrupt)
  | ((
      ev: WritableInterrupt,
      vm: WasmitoBackendVM,
    ) => Promise<WritableInterrupt>)
  | ((ev: WritableInterrupt) => WritableInterrupt)
  | ((ev: WritableInterrupt) => Promise<WritableInterrupt>)
  | AdviceNoArgs;

export type AdviceAfterHandlingInterrupt =
  | ((ev: ReadOnlyInterrupt) => void)
  | ((ev: ReadOnlyInterrupt) => Promise<void>)
  | ((ev: ReadOnlyInterrupt, vm: WasmitoBackendVM) => void)
  | ((ev: ReadOnlyInterrupt, vm: WasmitoBackendVM) => Promise<void>)
  | AdviceNoArgs;

export type AdviceInterrupt =
  | AdviceOnNewInterrupt
  | AdviceOnNewInterruptMut
  | AdviceBeforeHandlingInterrupt
  | AdviceBeforeHandlingInterruptMut
  | AdviceAfterHandlingInterrupt;

export interface InterruptAdviceEntry {
  advice: AdviceInterrupt;
  mutate: boolean;
  deployed: boolean;
}

type AdviceInterruptArray = InterruptAdviceEntry[];

/*
 * Keeps track of all the advices registered by an analysis and of the hooks
 * that need to be installed on the VM for them.
 *
 * Registering an advice only updates the registry. The hooks are installed
 * on the VM once the advice gets deployed (see `commitPending` and
 * `syncSites`). Removing an advice updates the hooks installed on the VM
 * such that the advices that remain keep working: a hook is only removed
 * from the VM once no advice needs it anymore.
 */
export class AdvicesRegistery {
  // for Instructions
  private readonly pauseHook: PauseVMHook;
  private readonly inspectNoStack: InspectStateHook<HookOnAddrSubContent>;
  private readonly inspectStack: InspectStateHook<HookOnAddrSubContent>;
  private readonly sites: Map<string, HookSite> = new Map();
  private readonly records: Map<AdviceID, AdviceRecord> = new Map();
  private readonly groups: Map<GroupID, AdviceID[]> = new Map();
  // request id of the inspect hook -> the deployment it belongs to
  private readonly deploymentsByReq: Map<number, SiteDeployment> = new Map();
  // sites whose hit is currently being handled. Changing the hooks of such
  // a site is deferred until the hit got handled.
  private readonly busySites: Set<string> = new Set();
  private readonly deferredSites: Set<HookSite> = new Set();
  // remove request -> the requests of the hooks it removes from the VM
  private readonly retiredBy: Map<
    HookOnWasmAddrRequest,
    HookOnWasmAddrRequest[]
  > = new Map();
  // > 0 while a hit (of an instruction or an interrupt) is being handled
  private hitDepth = 0;
  private nextAdviceId: AdviceID = 1;
  private nextGroupId: GroupID = 1;
  private nextSeq = 1;

  // for interrupts
  private readonly _reqsEvents: HookOnEventRequest[];
  private sentEventReqs = 0;
  private readonly advicesOnNewInterrupt: AdviceInterruptArray;
  private readonly advicesBeforeInterrupt: AdviceInterruptArray;
  private readonly advicesAfterInterrupt: AdviceInterruptArray;
  private readonly alreadyPaused: Set<HookOnEventMoment>;
  private readonly eventInspect: EventInspectHook<HookOnEventContent>;
  private readonly pauseVMHook: PauseVMHook;

  readonly mutexInstructions = new Mutex();
  readonly mutexInterrupts = new Mutex();

  constructor() {
    this.pauseHook = new PauseVMHook();
    this.inspectNoStack = new InspectStateHook<HookOnAddrSubContent>();
    this.inspectNoStack.includePC();
    this.inspectStack = new InspectStateHook<HookOnAddrSubContent>();
    this.inspectStack.includePC().includeStack();

    // for interrupts
    this.alreadyPaused = new Set<HookOnEventMoment>();
    this.eventInspect = new EventInspectHook<HookOnEventContent>();
    this.pauseVMHook = new PauseVMHook();
    this._reqsEvents = [];
    this.advicesOnNewInterrupt = [];
    this.advicesBeforeInterrupt = [];
    this.advicesAfterInterrupt = [];
  }

  get instructionsRequest(): HookOnWasmAddrRequest[] {
    return this._reqs;
  }

  get interruptRequests(): HookOnEventRequest[] {
    return this._reqsEvents;
  }

  getInstrStateMap(moment: HookOnWasmAddrMoment): Map<number, number> {
    switch (moment) {
      case HookOnWasmAddrMoment.HookBefore:
        return this.instrBeforeState;
      case HookOnWasmAddrMoment.HookAfter:
        return this.instrAfterState;
      case HookOnWasmAddrMoment.HookAround:
        return this.instrAroundState;
      default:
        throw new Error(`no instruction Map`);
    }
  }

  getPausedAddresses(moment: HookOnWasmAddrMoment): Set<number> {
    switch (moment) {
      case HookOnWasmAddrMoment.HookBefore:
        return this.instrPauseBefore;
      case HookOnWasmAddrMoment.HookAfter:
        return this.instrPauseAfter;
      case HookOnWasmAddrMoment.HookAround:
        return this.instrPauseAround;
      default:
        throw new Error(`no instr paused set`);
    }
  }

  getInspectState(
    moment: HookOnWasmAddrMoment,
    cbArgs: number,
    target: WasmInstruction | WASMFunction,
  ): InspectStateHook<HookOnAddrSubContent> {
    let m: string = '';
    const signature = signatureOf(target);
    switch (moment) {
      case HookOnWasmAddrMoment.HookBefore:
      case HookOnWasmAddrMoment.HookAround:
        m = signature.nrArgs > 0 ? this.beforeStack : this.beforeNoStack;
        break;
      case HookOnWasmAddrMoment.HookAfter:
        m = signature.nrResults > 0 ? this.afterStack : this.afterNoStack;
        break;
      default:
        throw new Error(`unsupported hook moment ${moment}`);
    }

    const h = this.states.get(m);
    assert(h !== undefined, `fail to find InspectStateHook for ${m}`);
    return h;
  }

  registerAdviceInstructionCallback(
    cb: (
      sub: SubscriptionContent<HookOnAddrSubContent, WasmState>,
    ) => Promise<void>,
  ): void {
    this.states.get(this.beforeNoStack)!.subscribe(cb);
    this.states.get(this.beforeStack)!.subscribe(cb);
    this.states.get(this.afterNoStack)!.subscribe(cb);
    this.states.get(this.afterStack)!.subscribe(cb);
  }

  registerAdviceInterruptCallback(
    cb:
      | ((data: SubscriptionContent<HookOnEventContent, WASM.Event>) => void)
      | ((data: SubscriptionContent<HookOnEventContent, WASM.Event>) => void),
  ): void {
    this.eventInspect.subscribe(cb);
  }

  getInterruptAdvices(moment: HookOnEventMoment): AdviceInterruptArray {
    switch (moment) {
      case HookOnEventMoment.onNewEvent:
        return this.advicesOnNewInterrupt;
      case HookOnEventMoment.beforeEventHandled:
        return this.advicesBeforeInterrupt;
      case HookOnEventMoment.afterEventHandled:
        return this.advicesAfterInterrupt;
      default:
        throw new Error(`invalid hook moment: ${moment}`);
    }
  }

  addOnEventRequest(req: HookOnEventRequest): number {
    return this._reqsEvents.push(req);
  }

  addInterruptAdvice(
    m: HookOnEventMoment,
    mutate: boolean,
    cb: AdviceInterrupt,
  ): number {
    const ads = this.getInterruptAdvices(m);
    const sizeBefore = ads.length;
    if (sizeBefore === 0) {
      const r = new HookOnEventRequest(m).addHook(this.eventInspect);
      this._reqsEvents.push(r);
    }

    if (mutate && !this.alreadyPaused.has(m)) {
      const r = new HookOnEventRequest(m).addHook(this.pauseVMHook);
      this._reqsEvents.push(r);
      this.alreadyPaused.add(m);
    }

    const sizeAfter = ads.push([cb, mutate]);
    return sizeAfter - sizeBefore;
  }

  addInstructionsAdvice(
    hm: HookOnWasmAddrMoment,
    instrs: InstructionHookTarget[],
    mutate: boolean,
    cb: (...args: any[]) => any,
    wasm: WasmModule,
  ) {
    if (instrs.length === 0) return 0;

    const sm = this.getInstrStateMap(hm);
    let advicesRegistered = 0;
    for (const { hookAddr, reportAddr } of instrs) {
      if (hm === HookOnWasmAddrMoment.HookAround) {
        this.assertAroundKindConsistent(hookAddr, reportAddr, wasm);
      }
      let stateIdx = sm.get(hookAddr);
      let req: HookOnWasmAddrRequest | undefined;
      if (stateIdx !== undefined) {
        req = this._reqs[stateIdx];
      } else {
        req = new HookOnWasmAddrRequest(hookAddr, hm);
        stateIdx = this._reqs.push(req) - 1;
        sm.set(hookAddr, stateIdx);
      }

      const reportTarget = resolveReportTarget(wasm, reportAddr);
      const state = this.getInspectState(hm, cb.length, reportTarget);
      if (
        req.hook === undefined ||
        state.doesInclude(InspectableState.stackState)
      ) {
        req.hook = state;
      }

      if (mutate) {
        const pausedAddresses = this.getPausedAddresses(hm);
        if (!pausedAddresses.has(hookAddr)) {
          const pauseReq = new HookOnWasmAddrRequest(hookAddr, hm).addHook(
            this.pauseHook,
          );
          this._reqs.push(pauseReq);
          pausedAddresses.add(hookAddr);
        }
      }
      advicesRegistered += this.storeInstructionAdvice(
        hm,
        hookAddr,
        cb,
        mutate,
        reportAddr,
      );
    }
    return advicesRegistered;
  }

  storeInstructionAdvice(
    moment: HookOnWasmAddrMoment,
    addr: number,
    cb: Advice<WasmInstruction>,
    mutable: boolean,
    reportAddr: number,
  ): number {
    let advices: AdviceMap | undefined;
    switch (moment) {
      case HookOnWasmAddrMoment.HookBefore: {
        advices = this.advicesBefore;
        break;
      }
      case HookOnWasmAddrMoment.HookAfter: {
        advices = this.advicesAfter;
        break;
      }
      case HookOnWasmAddrMoment.HookAround: {
        advices = this.advicesAround;
        break;
      }
      default:
        throw new Error(`unsupported hook moment ${moment}`);
    }

    const entry: AdviceEntry = {
      advice: cb,
      mutate: mutable,
      reportAddr: reportAddr,
    };
    const ads = advices.get(addr);
    if (ads === undefined) {
      advices.set(addr, [entry]);
      return 1;
    }
    const sizeBefore = ads.length;
    if (reportAddr !== addr) {
      let insertIdx = 0;
      while (insertIdx < ads.length && ads[insertIdx].reportAddr !== addr) {
        insertIdx++;
      }
      ads.splice(insertIdx, 0, entry);
    } else {
      ads.push(entry);
    }
    advices.set(addr, ads);
    return ads.length - sizeBefore;
  }

  private advicesMap(moment: HookOnWasmAddrMoment): AdviceMap {
    switch (moment) {
      case HookOnWasmAddrMoment.HookBefore:
        return this.advicesBefore;
      case HookOnWasmAddrMoment.HookAfter:
        return this.advicesAfter;
      case HookOnWasmAddrMoment.HookAround:
        return this.advicesAround;
      default:
        throw new Error('no moment advices');
    }
  }

  hasAdvices(moment: HookOnWasmAddrMoment, addr: number): boolean {
    return (this.advicesMap(moment).get(addr)?.length ?? 0) > 0;
  }

  hasMutatingAdvices(moment: HookOnWasmAddrMoment, addr: number): boolean {
    return (this.advicesMap(moment).get(addr) ?? []).some((a) => a.mutate);
  }

  /*
   * An around on a WASMFunction and an around on the function's first
   * instruction both hook the same address but replace different code (the
   * whole function vs that single instruction), so they cannot be combined.
   */
  private assertAroundKindConsistent(
    hookAddr: number,
    reportAddr: number,
    wasm: WasmModule,
  ): void {
    const existing = this.advicesAround.get(hookAddr) ?? [];
    if (existing.length === 0) return;
    const isFunc = isFunctionReportAddr(reportAddr);
    if (existing.some((e) => isFunctionReportAddr(e.reportAddr) !== isFunc)) {
      const target = resolveReportTarget(wasm, reportAddr);
      throw new Error(
        `Cannot register 'around' on '${target.name}' at addr ${hookAddr}: an 'around' replacing ${isFunc ? 'the single instruction' : 'the whole function'} is already registered on that address`,
      );
    }
  }

  getAdvices(moment: HookOnWasmAddrMoment, addr: number): AdviceArray {
    const advices = this.advicesMap(moment).get(addr);
    assertFatalHookError(
      advices !== undefined && advices.length > 0,
      `no ${moment} advices registed on addr ${addr}`,
    );
    return advices;
  }
}
