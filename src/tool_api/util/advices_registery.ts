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
  RemoveHookOnWasmAddrRequest,
} from '../../runtimes/wasmito_vm/requests/hook_on_wasm_addr_request';
import { APIRequest } from '../../runtimes/request_interface';
import { isErrorMessage } from '../../runtimes/request_msg';
import { assertFatalHookError, SubscriptionContent } from '../../hooks/hook';
import { WASM, WasmState } from '../../webassembly/wasm';
import { WasmInstruction } from '../../webassembly/wasm/wasm_instruction';
import { WasmModule } from '../../webassembly/wasm/wasm_module';
import { WASMFunction } from '../../webassembly/wasm/wasm_function';
import { WasmType } from '../../webassembly/wasm/opcode_type';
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

  /*
   * Interrupt requests that still have to be sent to the VM. Calling this
   * marks them as sent.
   */
  takePendingInterruptRequests(): HookOnEventRequest[] {
    const reqs = this._reqsEvents.slice(this.sentEventReqs);
    this.sentEventReqs = this._reqsEvents.length;
    return reqs;
  }

  get interruptRequests(): HookOnEventRequest[] {
    return this._reqsEvents;
  }

  /*
   * Whether the VM needs to report the stack when hooking for `target`.
   * This is driven by the signature of the reported target, not by the
   * instruction the hook is physically placed upon.
   */
  needsStack(
    moment: HookOnWasmAddrMoment,
    target: WasmInstruction | WASMFunction,
  ): boolean {
    const signature = signatureOf(target);
    switch (moment) {
      case HookOnWasmAddrMoment.HookBefore:
      case HookOnWasmAddrMoment.HookAround:
        return signature.nrArgs > 0;
      case HookOnWasmAddrMoment.HookAfter:
        return signature.nrResults > 0;
      default:
        throw new Error(`unsupported hook moment ${moment}`);
    }
  }

  private inspectHook(stack: boolean): InspectStateHook<HookOnAddrSubContent> {
    return stack ? this.inspectStack : this.inspectNoStack;
  }

  registerAdviceInstructionCallback(
    cb: (
      sub: SubscriptionContent<HookOnAddrSubContent, WasmState>,
    ) => Promise<void>,
  ): void {
    this.inspectNoStack.subscribe(cb);
    this.inspectStack.subscribe(cb);
  }

  registerAdviceInterruptCallback(
    cb:
      | ((data: SubscriptionContent<HookOnEventContent, WASM.Event>) => void)
      | ((data: SubscriptionContent<HookOnEventContent, WASM.Event>) => void),
  ): void {
    this.eventInspect.subscribe(cb);
  }

  /*
   * The deployed interrupt advices registered for `moment`.
   */
  getInterruptAdvices(moment: HookOnEventMoment): AdviceInterruptArray {
    return this.interruptAdvices(moment).filter((a) => a.deployed);
  }

  private interruptAdvices(moment: HookOnEventMoment): AdviceInterruptArray {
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
    const ads = this.interruptAdvices(m);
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

    const sizeAfter = ads.push({ advice: cb, mutate, deployed: false });
    return sizeAfter - sizeBefore;
  }

  /*
   * Creates a new (empty) advice. Hook targets get added to it with
   * `addInstructionsAdvice`.
   */
  newAdvice(internal: boolean = false): AdviceID {
    const id = this.nextAdviceId++;
    this.records.set(id, {
      id,
      entries: [],
      sites: new Set(),
      internal,
      group: undefined,
      removed: false,
    });
    return id;
  }

  /*
   * Registers `cb` on each of the given hook targets. The advice becomes
   * part of advice `adviceId` (a new advice is created when omitted).
   * Returns the number of hook targets registered.
   */
  addInstructionsAdvice(
    hm: HookOnWasmAddrMoment,
    instrs: InstructionHookTarget[],
    mutate: boolean,
    cb: (...args: any[]) => any,
    wasm: WasmModule,
    adviceId?: AdviceID,
  ): number {
    const id = adviceId ?? this.newAdvice();
    if (instrs.length === 0) return 0;

    let advicesRegistered = 0;
    for (const { hookAddr, reportAddr } of instrs) {
      if (hm === HookOnWasmAddrMoment.HookAround) {
        this.assertAroundKindConsistent(hookAddr, reportAddr, wasm);
      }
      const reportTarget = resolveReportTarget(wasm, reportAddr);
      advicesRegistered += this.storeInstructionAdvice(
        hm,
        hookAddr,
        cb,
        mutate,
        reportAddr,
        id,
        this.needsStack(hm, reportTarget),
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
    adviceId?: AdviceID,
    needsStack: boolean = false,
  ): number {
    const id = adviceId ?? this.newAdvice();
    const record = this.records.get(id);
    assert(record !== undefined, `no advice with id ${id}`);

    const entry: AdviceEntry = {
      advice: cb,
      mutate: mutable,
      reportAddr: reportAddr,
      adviceId: id,
      needsStack,
      deployed: false,
      removed: false,
      sinceSeq: Infinity, // no hook handles advice as it is not deployed
    };
    const site = this.getOrCreateSite(moment, addr);
    record.entries.push(entry);
    record.sites.add(site);

    const ads = site.entries;
    // internal advices (e.g. the one closing the analysis once `main`
    // returns) always run after the advices of the user, also after the
    // ones deployed later on
    let limit = ads.length;
    if (!record.internal) {
      while (limit > 0 && this.isInternalEntry(ads[limit - 1])) limit--;
    }
    if (reportAddr !== addr) {
      // advices reported for another target than the hooked instruction
      // itself (e.g. a Loop or a WASMFunction) run first
      let insertIdx = 0;
      while (insertIdx < limit && ads[insertIdx].reportAddr !== addr) {
        insertIdx++;
      }
      ads.splice(insertIdx, 0, entry);
    } else {
      ads.splice(limit, 0, entry);
    }
    return 1;
  }

  private isInternalEntry(e: AdviceEntry): boolean {
    return this.records.get(e.adviceId)?.internal ?? false;
  }

  private getOrCreateSite(
    moment: HookOnWasmAddrMoment,
    addr: number,
  ): HookSite {
    const key = siteKey(moment, addr);
    let site = this.sites.get(key);
    if (site === undefined) {
      site = new HookSite(moment, addr);
      this.sites.set(key, site);
    }
    return site;
  }

  site(moment: HookOnWasmAddrMoment, addr: number): HookSite | undefined {
    return this.sites.get(siteKey(moment, addr));
  }

  /*
   * The deployment of a site whose inspect hook was registered with the
   * request with id `reqId`.
   */
  deploymentOf(reqId: number): SiteDeployment | undefined {
    return this.deploymentsByReq.get(reqId);
  }

  hasAdvices(moment: HookOnWasmAddrMoment, addr: number): boolean {
    const nrOfEntries = this.site(moment, addr)?.activeEntries().length ?? 0;
    return nrOfEntries > 0;
  }

  hasMutatingAdvices(moment: HookOnWasmAddrMoment, addr: number): boolean {
    const entries = this.site(moment, addr)?.activeEntries() ?? [];
    return entries.some((a) => a.mutate);
  }

  /*
   * Whether hooks for `moment` are currently installed on the VM for `addr`.
   */
  isInstalled(moment: HookOnWasmAddrMoment, addr: number): boolean {
    return this.site(moment, addr)?.vm !== undefined;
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
    const entries =
      this.site(HookOnWasmAddrMoment.HookAround, hookAddr)?.entries ?? [];
    const existing = entries.filter((e) => !e.removed);
    if (existing.length === 0) return;
    const isFunc = isFunctionReportAddr(reportAddr);
    if (existing.some((e) => isFunctionReportAddr(e.reportAddr) !== isFunc)) {
      const target = resolveReportTarget(wasm, reportAddr);
      throw new Error(
        `Cannot register 'around' on '${target.name}' at addr ${hookAddr}: an 'around' replacing ${isFunc ? 'the single instruction' : 'the whole function'} is already registered on that address`,
      );
    }
  }

  /*
   * All the registered advices (deployed or not) that are not removed on
   * `addr` for `moment`.
   */
  getAdvices(moment: HookOnWasmAddrMoment, addr: number): AdviceArray {
    const entries = this.site(moment, addr)?.entries ?? [];
    const advices = entries.filter((e) => !e.removed);
    assertFatalHookError(
      advices.length > 0,
      `no ${moment} advices registed on addr ${addr}`,
    );
    return advices;
  }

  /*
   * Marks all the advices registered since the last call as deployed and
   * bundles the advices (that are not internal) into a new group.
   * Returns the group and the sites whose hooks need to be synced with the
   * VM.
   */
  commitPending(): { group: GroupID; sites: HookSite[] } {
    const group = this.nextGroupId++;
    const ids: AdviceID[] = [];
    const sites = new Set<HookSite>();
    for (const record of this.records.values()) {
      if (record.removed || record.group !== undefined) continue;
      for (const e of record.entries) e.deployed = true;
      for (const s of record.sites) sites.add(s);
      if (!record.internal) {
        record.group = group;
        ids.push(record.id);
      } else {
        // internal advices are never part of a group. Mark them such that
        // they are not considered pending anymore.
        record.group = 0;
      }
    }
    this.groups.set(group, ids);
    for (const moment of [
      HookOnEventMoment.onNewEvent,
      HookOnEventMoment.beforeEventHandled,
      HookOnEventMoment.afterEventHandled,
    ]) {
      for (const a of this.interruptAdvices(moment)) a.deployed = true;
    }
    return { group, sites: Array.from(sites) };
  }

  /*
   * The ids of the advices deployed in group `group`, including the ones
   * that got removed since.
   */
  adviceIdsOf(group: GroupID): AdviceID[] | undefined {
    const ids = this.groups.get(group);
    return ids === undefined ? undefined : [...ids];
  }

  groupOf(id: AdviceID): GroupID | undefined {
    const g = this.records.get(id)?.group;
    return g === 0 ? undefined : g;
  }

  isRemoved(id: AdviceID): boolean {
    return this.records.get(id)?.removed ?? true;
  }

  isUserAdvice(id: AdviceID): boolean {
    const r = this.records.get(id);
    return r !== undefined && !r.internal;
  }

  /*
   * Removes the advice `id`. Returns the sites whose hooks need to be synced
   * with the VM, or undefined when there is no (non removed) user advice
   * with that id.
   */
  removeAdvice(id: AdviceID): HookSite[] | undefined {
    const record = this.records.get(id);
    if (record === undefined || record.removed || record.internal)
      return undefined;
    record.removed = true;
    for (const e of record.entries) e.removed = true;
    for (const site of record.sites) {
      site.entries = site.entries.filter((e) => !e.removed);
    }
    return Array.from(record.sites);
  }

  removeGroup(group: GroupID): HookSite[] | undefined {
    const ids = this.groups.get(group);
    if (ids === undefined) return undefined;
    const sites = new Set<HookSite>();
    for (const id of ids) {
      for (const s of this.removeAdvice(id) ?? []) sites.add(s);
    }
    return Array.from(sites);
  }

  /*
   * Removes every advice registered by the user (deployed or not).
   */
  removeAll(): HookSite[] {
    const sites = new Set<HookSite>();
    for (const r of this.records.values()) {
      if (r.internal) continue;
      for (const s of this.removeAdvice(r.id) ?? []) sites.add(s);
    }
    return Array.from(sites);
  }

  /*
   * Computes the requests that make the VM hooks of `sites` match the
   * advices that are deployed. A site whose configuration does not change
   * is left untouched. Otherwise, its hooks are removed from the VM and, if
   * still needed, installed again with the new configuration. Sites
   * currently handling a hit are deferred (see `releaseSite`).
   */
  planSync(sites: Iterable<HookSite>): HookOnWasmAddrRequest[] {
    const reqs: HookOnWasmAddrRequest[] = [];
    for (const site of sites) {
      if (this.busySites.has(site.key)) {
        this.deferredSites.add(site);
        continue;
      }
      this.deferredSites.delete(site);
      const desired = site.desiredConfig;
      if (!sameConfig(desired, site.vm)) {
        if (site.vm !== undefined) {
          const remove = new RemoveHookOnWasmAddrRequest(
            site.addr,
            site.moment,
          );
          // the old requests are retired once the VM acked the removal (see
          // `retire`), hits reported before still have to be handled
          this.retiredBy.set(remove, site.vm.requests);
          reqs.push(remove);
          site.vm = undefined;
        }
        if (desired !== undefined) {
          const inspect = new HookOnWasmAddrRequest(site.addr, site.moment);
          inspect.addHook(this.inspectHook(desired.stack));
          const requests = [inspect];
          if (desired.pause) {
            requests.push(
              new HookOnWasmAddrRequest(site.addr, site.moment).addHook(
                this.pauseHook,
              ),
            );
          }
          const deployment: SiteDeployment = {
            ...desired,
            seq: this.nextSeq++,
            requests,
          };
          this.deploymentsByReq.set(inspect.id, deployment);
          site.vm = deployment;
          reqs.push(...requests);
        }
      }
      if (site.vm !== undefined) {
        for (const e of site.activeEntries()) {
          if (e.sinceSeq === Infinity) e.sinceSeq = site.vm.seq;
        }
      }
    }
    return reqs;
  }

  /*
   * Brings the VM hooks of `sites` in line with the deployed advices.
   */
  async syncSites(
    vm: WasmitoBackendVM,
    sites: Iterable<HookSite>,
    inBulk: boolean = true,
    timeoutPerRequestMs?: number,
  ): Promise<void> {
    const reqs = this.planSync(sites);
    if (reqs.length === 0 || vm.isClosed()) return;
    await vm.sendRequests(reqs, inBulk, timeoutPerRequestMs);
    this.retire(reqs);
    assertRequestsSucceeded(reqs);
  }

  /*
   * Closes the subscriptions of the requests whose hooks got removed by one
   * of the (acked) `reqs`. The VM sends its messages in order, so after the
   * ack of a removal no hit is reported anymore for the removed hooks.
   * Closing them earlier would make the requests manager drop hits that
   * were reported before the removal but are not yet received.
   */
  private retire(reqs: HookOnWasmAddrRequest[]): void {
    for (const req of reqs) {
      const old = this.retiredBy.get(req);
      if (old === undefined) continue;
      this.retiredBy.delete(req);
      for (const r of old) {
        r.closeSubscription();
        this.deploymentsByReq.delete(r.id);
      }
    }
  }

  /*
   * Runs `fn` which handles a hit reported by the VM. Advices called by `fn`
   * may remove or deploy advices (see `handlingHit`).
   */
  async handleHit<T>(fn: () => Promise<T>): Promise<T> {
    this.hitDepth++;
    try {
      return await fn();
    } finally {
      this.hitDepth--;
    }
  }

  /*
   * Whether a hit reported by the VM is currently being handled, i.e. an
   * advice may be running.
   */
  get handlingHit(): boolean {
    return this.hitDepth > 0;
  }

  /*
   * Marks `site` as handling a hit: changes to its hooks get deferred until
   * `releaseSite` gets called.
   */
  occupySite(site: HookSite): void {
    this.busySites.add(site.key);
  }

  /*
   * Ends the handling of a hit of `site` and applies the changes to the
   * hooks of the sites that got deferred meanwhile.
   */
  async releaseSite(site: HookSite, vm: WasmitoBackendVM): Promise<void> {
    this.busySites.delete(site.key);
    const deferred = Array.from(this.deferredSites).filter(
      (s) => !this.busySites.has(s.key),
    );
    if (deferred.length === 0) return;
    await this.syncSites(vm, deferred);
  }
}

export function assertRequestsSucceeded(reqs: APIRequest<any>[]): void {
  for (const req of reqs) {
    const response = req.responseMessage;
    if (isErrorMessage(response)) {
      throw new Error(
        `Request '${req.description()}' failed. Reason: ${response.error_msg} (error code ${response.error_code})`,
      );
    }
  }
}
