import { expect } from 'chai';
import path from 'path';
import { WasmModule } from '../../src/webassembly/wasm/wasm_module';
import { WasmCode } from '../../src/webassembly/wasm/wasm_opcode';
import { AdvicesRegistery } from '../../src/tool_api/util/advices_registery';
import { instruction } from '../../src/tool_api/util/analyse_instruction';
import {
  HookOnWasmAddrMoment,
  HookOnWasmAddrRequest,
  RemoveHookOnWasmAddrRequest,
} from '../../src/runtimes/wasmito_vm/requests/hook_on_wasm_addr_request';
import { PauseVMHook } from '../../src/hooks/hook_run_pause';
import { InspectStateHook } from '../../src/hooks/hook_inspect_state';
import { InspectableState } from '../../src/runtimes/wasmito_vm/requests/inspect_request';

/*
 * Unit tests (no VM involved) checking which requests the registry sends to
 * the VM when advices get deployed and removed.
 */
describe('Removing and redeploying advices (registery)', function () {
  const wasm = new WasmModule(path.resolve('./test/data/wat/fac/fac.wasm'));
  const factorial = wasm.getFunction(0)!;
  const mul = factorial.instructionsFromOpcode(WasmCode.I32Mul)[0];
  const sub = factorial.instructionsFromOpcode(WasmCode.I32Sub)[0];
  const timeout = 1000;
  let reg: AdvicesRegistery;

  const before = (target: any, cb: (...args: any[]) => any) =>
    instruction(reg, 'before', target, wasm, timeout, cb as any, false);
  const beforeMut = (target: any, cb: (...args: any[]) => any) =>
    instruction(reg, 'before', target, wasm, timeout, cb as any, true);
  const after = (target: any, cb: (...args: any[]) => any) =>
    instruction(reg, 'after', target, wasm, timeout, cb as any, false);
  const around = (target: any, cb: (...args: any[]) => any) =>
    instruction(reg, 'around', target, wasm, timeout, cb as any, true);

  // deploys the pending advices and returns the requests that would be sent
  const deploy = () => {
    const { group, sites } = reg.commitPending();
    return { group, reqs: reg.planSync(sites) };
  };

  const isRemove = (r: HookOnWasmAddrRequest): boolean =>
    r.constructor === RemoveHookOnWasmAddrRequest;
  const isPause = (r: HookOnWasmAddrRequest) =>
    !isRemove(r) && r.hook instanceof PauseVMHook;
  const isInspect = (r: HookOnWasmAddrRequest) =>
    !isRemove(r) && r.hook instanceof InspectStateHook;
  const inspectsStack = (r: HookOnWasmAddrRequest) =>
    (r.hook as InspectStateHook<unknown>).doesInclude(
      InspectableState.stackState,
    );

  beforeEach(() => {
    reg = new AdvicesRegistery();
  });

  it('assigns a distinct id to every advice and a group id to every deploy', () => {
    const a = before(mul, () => {});
    const b = after(mul, () => {});
    const { group: g1 } = deploy();
    const c = before(sub, () => {});
    const { group: g2 } = deploy();

    expect(new Set([a, b, c]).size).to.equal(3);
    expect(g1).to.not.equal(g2);
    expect(reg.adviceIdsOf(g1)).to.have.members([a, b]);
    expect(reg.adviceIdsOf(g2)).to.deep.equal([c]);
    expect(reg.groupOf(a)).to.equal(g1);
    expect(reg.groupOf(c)).to.equal(g2);
  });

  it('a group only contains the advices registered since the previous deploy', () => {
    deploy();
    const { group, reqs } = deploy();
    expect(reg.adviceIdsOf(group)).to.deep.equal([]);
    expect(reqs).to.deep.equal([]);
  });

  it('installs one inspect hook per hooked address and moment', () => {
    before(mul, () => {});
    before(mul, () => {});
    after(mul, () => {});
    const { reqs } = deploy();
    expect(reqs.length).to.equal(2);
    expect(reqs.every(isInspect)).to.equal(true);
    expect(reqs.map((r) => r.hookMoment)).to.have.members([
      HookOnWasmAddrMoment.HookBefore,
      HookOnWasmAddrMoment.HookAfter,
    ]);
  });

  it('removing an advice that was not deployed sends nothing', () => {
    const a = before(mul, () => {});
    const sites = reg.removeAdvice(a)!;
    expect(reg.planSync(sites)).to.deep.equal([]);
    expect(reg.isRemoved(a)).to.equal(true);
    // and nothing gets installed upon deploy
    const { reqs } = deploy();
    expect(reqs).to.deep.equal([]);
  });

  it('keeps the hook when another advice still needs it', () => {
    const a = before(mul, () => {});
    before(mul, () => {});
    deploy();
    const reqs = reg.planSync(reg.removeAdvice(a)!);
    expect(reqs).to.deep.equal([]);
    expect(
      reg.isInstalled(HookOnWasmAddrMoment.HookBefore, mul.startAddress),
    ).to.equal(true);
    expect(
      reg
        .site(HookOnWasmAddrMoment.HookBefore, mul.startAddress)!
        .activeEntries().length,
    ).to.equal(1);
  });

  it('removes the hook of the right moment once the last advice is removed', () => {
    const a = before(mul, () => {});
    const b = after(mul, () => {});
    deploy();
    const reqs = reg.planSync(reg.removeAdvice(b)!);
    expect(reqs.length).to.equal(1);
    expect(isRemove(reqs[0])).to.equal(true);
    expect(reqs[0].wasmAddr).to.equal(mul.startAddress);
    expect(reqs[0].hookMoment).to.equal(HookOnWasmAddrMoment.HookAfter);
    expect(
      reg.isInstalled(HookOnWasmAddrMoment.HookAfter, mul.startAddress),
    ).to.equal(false);
    // the before advice is untouched
    expect(
      reg.isInstalled(HookOnWasmAddrMoment.HookBefore, mul.startAddress),
    ).to.equal(true);
    expect(reg.isRemoved(a)).to.equal(false);
  });

  it('reinstalls the hook without pausing once the last mutating advice is removed', () => {
    const mut = beforeMut(mul, (_i: any, args: any) => args);
    before(mul, () => {});
    const { reqs: deployed } = deploy();
    expect(deployed.some(isPause)).to.equal(true);

    const reqs = reg.planSync(reg.removeAdvice(mut)!);
    expect(reqs.map(isRemove)).to.deep.equal([true, false]);
    expect(isInspect(reqs[1])).to.equal(true);
    expect(reqs.some(isPause)).to.equal(false);
  });

  it('reinstalls a hook that has to pause once a mutating advice is deployed on it', () => {
    before(mul, () => {});
    deploy();
    beforeMut(mul, (_i: any, args: any) => args);
    const { reqs } = deploy();
    expect(reqs.length).to.equal(3);
    expect(isRemove(reqs[0])).to.equal(true);
    expect(isInspect(reqs[1])).to.equal(true);
    expect(isPause(reqs[2])).to.equal(true);
  });

  it('reinstalls a hook that has to report the stack once an advice needing it is deployed', () => {
    // the first instruction of factorial takes no args, factorial itself does
    before(factorial.body[0], () => {});
    const { reqs: first } = deploy();
    expect(inspectsStack(first[0])).to.equal(false);
    before(factorial, (_f: any, _args: any) => {});
    const { reqs } = deploy();
    expect(isRemove(reqs[0])).to.equal(true);
    expect(inspectsStack(reqs[1])).to.equal(true);
  });

  it('does not touch the hook when a newly deployed advice needs nothing more', () => {
    before(mul, () => {});
    deploy();
    before(mul, () => {});
    const { reqs } = deploy();
    expect(reqs).to.deep.equal([]);
  });

  it('an advice only becomes active once deployed', () => {
    before(mul, () => {});
    deploy();
    const b = before(mul, () => {});
    const site = reg.site(HookOnWasmAddrMoment.HookBefore, mul.startAddress)!;
    expect(site.activeEntries().map((e) => e.adviceId)).to.not.include(b);
    deploy();
    expect(site.activeEntries().map((e) => e.adviceId)).to.include(b);
  });

  it('hits reported by an older deployment of a hook do not run advices deployed later', () => {
    before(factorial.body[0], () => {});
    deploy();
    const site = reg.site(
      HookOnWasmAddrMoment.HookBefore,
      factorial.body[0].startAddress,
    )!;
    const oldSeq = site.vm!.seq;
    // needs the stack, so the hook gets reinstalled
    const b = before(factorial, (_f: any, _args: any) => {});
    deploy();
    expect(site.vm!.seq).to.be.greaterThan(oldSeq);
    expect(site.activeEntries(oldSeq).map((e) => e.adviceId)).to.not.include(b);
    expect(site.activeEntries(site.vm!.seq).map((e) => e.adviceId)).to.include(
      b,
    );
  });

  it('removes all the advices of a group', () => {
    const a = before(mul, () => {});
    const b = after(sub, () => {});
    const { group: g1 } = deploy();
    const c = before(mul, () => {});
    deploy();

    const reqs = reg.planSync(reg.removeGroup(g1)!);
    // `before mul` is still needed by `c`, `after sub` is not
    expect(reqs.length).to.equal(1);
    expect(isRemove(reqs[0])).to.equal(true);
    expect(reqs[0].wasmAddr).to.equal(sub.startAddress);
    expect(reqs[0].hookMoment).to.equal(HookOnWasmAddrMoment.HookAfter);
    expect(reg.isRemoved(a)).to.equal(true);
    expect(reg.isRemoved(b)).to.equal(true);
    expect(reg.isRemoved(c)).to.equal(false);
  });

  it('returns undefined when removing an unknown or already removed advice/group', () => {
    const a = before(mul, () => {});
    deploy();
    expect(reg.removeAdvice(12345)).to.equal(undefined);
    expect(reg.removeGroup(12345)).to.equal(undefined);
    expect(reg.removeAdvice(a)).to.not.equal(undefined);
    expect(reg.removeAdvice(a)).to.equal(undefined);
  });

  it('internal advices are neither grouped nor removable', () => {
    const internal = instruction(
      reg,
      'after',
      wasm.getMainFunction(),
      wasm,
      timeout,
      () => {},
      false,
      true,
    );
    const user = before(mul, () => {});
    const { group } = deploy();
    expect(reg.adviceIdsOf(group)).to.deep.equal([user]);
    expect(reg.removeAdvice(internal)).to.equal(undefined);
    const reqs = reg.planSync(reg.removeAll());
    expect(reqs.length).to.equal(1);
    expect(reqs[0].wasmAddr).to.equal(mul.startAddress);
    expect(reg.isRemoved(internal)).to.equal(false);
  });

  it('removing an around advice is deferred while its hook is handling a hit', () => {
    const a = around(mul, () => {});
    deploy();
    const site = reg.site(HookOnWasmAddrMoment.HookAround, mul.startAddress)!;
    reg.occupySite(site);
    expect(reg.planSync(reg.removeAdvice(a)!)).to.deep.equal([]);
    // the VM still has the hook such that it accepts the around result
    expect(
      reg.isInstalled(HookOnWasmAddrMoment.HookAround, mul.startAddress),
    ).to.equal(true);
  });

  it('serialises the moment of a remove request', () => {
    const data = new RemoveHookOnWasmAddrRequest(
      mul.startAddress,
      HookOnWasmAddrMoment.HookAround,
    ).getData();
    // ends with the moment `03` (around) followed by `00` (remove)
    expect(data.trim().slice(-4)).to.equal('0300');
  });
});
