import { expect } from 'chai';
import path from 'path';
import { WasmitoBackendVM } from '../../src/runtimes/wasmito_vm/wasmito_vm';
import { WasmAnalysis } from '../../src/tool_api/wasm_analysis';
import { WasmModule } from '../../src/webassembly/wasm/wasm_module';
import { WasmCode } from '../../src/webassembly/wasm/wasm_opcode';
import { WASMFunction } from '../../src/webassembly/wasm/wasm_function';
import { WasmInstruction } from '../../src/webassembly/wasm/wasm_instruction';
import { WASM } from '../../src/webassembly/wasm';
import {
  ReadOnlyWasmValue,
  WritableWasmValue,
} from '../../src/tool_api/interrupts';
import { HookOnWasmAddrMoment } from '../../src/runtimes/wasmito_vm/requests/hook_on_wasm_addr_request';
import { AdvicesRegistery } from '../../src/tool_api/util/advices_registery';
import { spawnDevVM } from '../../tool_examples/spawn_vm';

/*
 * test/data/wat/fac/fac.wat computes fac(5) = 120 recursively:
 *  - `factorial` gets called 5 times (n = 5, 4, 3, 2, 1)
 *  - its `i32.sub` executes 4 times (n = 5, 4, 3, 2) before recursing
 *  - its `i32.mul` executes 4 times while returning (n = 2, 3, 4, 5)
 */
describe('Removing advices and deploying advices at runtime', function () {
  let wasm: WasmModule;
  let vmConnection: WasmitoBackendVM;
  let analysis: WasmAnalysis;
  let factorial: WASMFunction;
  let mul: WasmInstruction;
  let sub: WasmInstruction;
  let mainResult: number | undefined;
  this.timeout(0);

  const i32 = (v: number) => WritableWasmValue.new(WASM.Type.i32, v);
  const registery = (): AdvicesRegistery => (analysis as any)._advices;
  const installed = (moment: HookOnWasmAddrMoment, i: WasmInstruction) =>
    registery().isInstalled(moment, i.startAddress);

  const observeMainResult = () =>
    analysis.after(
      wasm.getMainFunction(),
      (_f: WASMFunction, r: ReadOnlyWasmValue | undefined) => {
        mainResult = Number(r?.value);
      },
    );

  before('Parse Module', async () => {
    wasm = new WasmModule(path.resolve('./test/data/wat/fac/fac.wasm'));
    factorial = wasm.getFunction(0)!;
    mul = factorial.instructionsFromOpcode(WasmCode.I32Mul)[0];
    sub = factorial.instructionsFromOpcode(WasmCode.I32Sub)[0];
  });

  beforeEach(async () => {
    mainResult = undefined;
    vmConnection = await spawnDevVM(wasm);
    analysis = new WasmAnalysis(wasm, vmConnection);
  });

  afterEach('Kill VM', async () => {
    await vmConnection?.close();
  });

  describe('advice and group ids', function () {
    it('registering advices returns ids and deploying returns a group id', async () => {
      const a = analysis.before(factorial, () => {});
      const b = analysis.after(mul, () => {});
      const g1 = await analysis.deploy();
      expect(a).to.not.equal(b);
      expect(analysis.advicesOfGroup(g1)).to.have.members([a, b]);
      expect(analysis.groupOf(a)).to.equal(g1);
      await analysis.run();
    });

    it('removing unknown or already removed advices returns false', async () => {
      const a = analysis.before(factorial, () => {});
      const g = await analysis.deploy();
      expect(await analysis.removeAdvice(a + 1000)).to.equal(false);
      expect(await analysis.removeGroup(g + 1000)).to.equal(false);
      expect(await analysis.removeAdvice(a)).to.equal(true);
      expect(await analysis.removeAdvice(a)).to.equal(false);
      await analysis.run();
    });
  });

  describe('removing advices', function () {
    it('an advice removed before deploying never runs', async () => {
      let calls = 0;
      const a = analysis.before(factorial, () => calls++);
      expect(await analysis.removeAdvice(a)).to.equal(true);
      await analysis.deploy();
      expect(
        installed(HookOnWasmAddrMoment.HookBefore, factorial.body[0]),
      ).to.equal(false);
      observeMainResult();
      await analysis.deploy();
      await analysis.run();
      expect(calls).to.equal(0);
      expect(mainResult).to.equal(120);
    });

    it('an advice removed before running never runs', async () => {
      let calls = 0;
      const a = analysis.before(factorial, () => calls++);
      observeMainResult();
      await analysis.deploy();
      expect(
        installed(HookOnWasmAddrMoment.HookBefore, factorial.body[0]),
      ).to.equal(true);
      await analysis.removeAdvice(a);
      expect(
        installed(HookOnWasmAddrMoment.HookBefore, factorial.body[0]),
      ).to.equal(false);
      await analysis.run();
      expect(calls).to.equal(0);
      expect(mainResult).to.equal(120);
    });

    it('an advice can remove itself and the VM stops intercepting', async () => {
      let calls = 0;
      const id = analysis.before(factorial, async () => {
        calls++;
        await analysis.removeAdvice(id);
      });
      observeMainResult();
      await analysis.deploy();
      await analysis.run();
      expect(calls).to.equal(1);
      expect(analysis.isRemoved(id)).to.equal(true);
      expect(
        installed(HookOnWasmAddrMoment.HookBefore, factorial.body[0]),
      ).to.equal(false);
      expect(mainResult).to.equal(120);
    });

    it('the other advice on the same instruction keeps running', async () => {
      let removedCalls = 0;
      let keptCalls = 0;
      const removed = analysis.before(factorial, async () => {
        removedCalls++;
        if (removedCalls === 2) await analysis.removeAdvice(removed);
      });
      analysis.before(factorial, () => keptCalls++);
      observeMainResult();
      await analysis.deploy();
      await analysis.run();
      expect(removedCalls).to.equal(2);
      expect(keptCalls).to.equal(5);
      expect(
        installed(HookOnWasmAddrMoment.HookBefore, factorial.body[0]),
      ).to.equal(true);
      expect(mainResult).to.equal(120);
    });

    it('removing an advice by another advice stops it within the same hit', async () => {
      let first = 0;
      let second = 0;
      // runs first and removes the second one on the third call
      analysis.before(factorial, async () => {
        first++;
        if (first === 3) await analysis.removeAdvice(secondId);
      });
      const secondId = analysis.before(factorial, () => second++);
      await analysis.deploy();
      await analysis.run();
      expect(first).to.equal(5);
      expect(second).to.equal(2);
    });

    it('removing an advice hooking many instructions unhooks all of them', async () => {
      let localGets = 0;
      const id = analysis.before(WasmCode.LocalGet, async () => {
        localGets++;
        if (localGets === 3) await analysis.removeAdvice(id);
      });
      observeMainResult();
      await analysis.deploy();
      await analysis.run();
      expect(localGets).to.equal(3);
      for (const lg of wasm.instructionsFromOpcode(WasmCode.LocalGet)) {
        expect(installed(HookOnWasmAddrMoment.HookBefore, lg)).to.equal(false);
      }
      expect(mainResult).to.equal(120);
    });

    it('removing an after advice keeps the before advice of the same instruction', async () => {
      let befores = 0;
      let afters = 0;
      analysis.before(mul, () => befores++);
      const id = analysis.after(mul, async () => {
        afters++;
        await analysis.removeAdvice(id);
      });
      observeMainResult();
      await analysis.deploy();
      await analysis.run();
      expect(befores).to.equal(4);
      expect(afters).to.equal(1);
      expect(mainResult).to.equal(120);
    });

    it('removing the only mutating advice does not leave the VM paused', async () => {
      let mutCalls = 0;
      let readCalls = 0;
      const mutId = analysis.beforeMut(
        factorial,
        (_f: WASMFunction, args: WritableWasmValue[]) => {
          mutCalls++;
          return args;
        },
      );
      analysis.before(factorial, async () => {
        readCalls++;
        if (readCalls === 1) await analysis.removeAdvice(mutId);
      });
      observeMainResult();
      await analysis.deploy();
      await analysis.run();
      expect(mutCalls).to.equal(1);
      expect(readCalls).to.equal(5);
      expect(mainResult).to.equal(120);
    });

    it('a removed mutating advice no longer changes the arguments', async () => {
      // the first call fac(5) becomes fac(3) and the advice is removed: 3! = 6
      const callFac = wasm.getMainFunction().allInstructions[1];
      let calls = 0;
      const id = analysis.beforeMut(
        factorial,
        async (_f: WASMFunction, args: WritableWasmValue[]) => {
          calls++;
          args[0].value = 3;
          await analysis.removeAdvice(id);
          return args;
        },
      );
      let facArg: number | undefined;
      analysis.before(
        callFac,
        (_i: WasmInstruction, args: ReadOnlyWasmValue[]) => {
          facArg = Number(args[0].value);
        },
      );
      observeMainResult();
      await analysis.deploy();
      await analysis.run();
      expect(facArg).to.equal(5);
      expect(calls).to.equal(1);
      expect(mainResult).to.equal(6);
    });

    it('remove() removes every advice but the analysis still finishes', async () => {
      let calls = 0;
      analysis.before(factorial, async () => {
        calls++;
        await analysis.remove();
      });
      analysis.after(mul, () => calls++);
      await analysis.deploy();
      await analysis.run();
      expect(calls).to.equal(1);
    });
  });

  describe('removing groups', function () {
    it('removes all the advices deployed together and keeps the others', async () => {
      let subs = 0;
      let muls = 0;
      let calls = 0;
      analysis.before(sub, () => subs++);
      analysis.after(mul, () => muls++);
      const g1 = await analysis.deploy();

      analysis.before(factorial, async () => {
        calls++;
        if (calls === 3) await analysis.removeGroup(g1);
      });
      observeMainResult();
      const g2 = await analysis.deploy();
      expect(g1).to.not.equal(g2);

      await analysis.run();
      // `i32.sub` ran for n = 5 and 4 before the group got removed on the
      // third call (n = 3); all multiplications happen afterwards
      expect(subs).to.equal(2);
      expect(muls).to.equal(0);
      expect(calls).to.equal(5);
      expect(installed(HookOnWasmAddrMoment.HookBefore, sub)).to.equal(false);
      expect(installed(HookOnWasmAddrMoment.HookAfter, mul)).to.equal(false);
      expect(mainResult).to.equal(120);
    });

    it('keeps the hook of an instruction that is hooked by another group', async () => {
      let g1Calls = 0;
      let g2Calls = 0;
      analysis.before(mul, () => g1Calls++);
      const g1 = await analysis.deploy();
      analysis.before(mul, async () => {
        g2Calls++;
        if (g2Calls === 1) await analysis.removeGroup(g1);
      });
      await analysis.deploy();
      await analysis.run();
      // both ran on the first multiplication, then only the second one
      expect(g1Calls).to.equal(1);
      expect(g2Calls).to.equal(4);
    });
  });

  describe('deploying at runtime', function () {
    // The advices deploying at runtime are mutating ones such that the VM is
    // paused while deploying. Otherwise the VM keeps running and whether
    // the newly deployed hooks are in place in time depends on timing.
    const pausing =
      (cb: () => Promise<void>) =>
      async (_f: WASMFunction, args: WritableWasmValue[]) => {
        await cb();
        return args;
      };

    it('advices registered after deploy only run once deployed again', async () => {
      let calls = 0;
      let subs = 0;
      let muls = 0;
      let g2: number | undefined;
      analysis.beforeMut(
        factorial,
        pausing(async () => {
          calls++;
          if (calls === 2) {
            analysis.before(sub, () => subs++);
            analysis.after(mul, () => muls++);
            g2 = await analysis.deploy();
          }
        }),
      );
      observeMainResult();
      const g1 = await analysis.deploy();
      await analysis.run();

      expect(calls).to.equal(5);
      // the `i32.sub` of n = 5 executed before the second call
      expect(subs).to.equal(3);
      expect(muls).to.equal(4);
      expect(g2).to.not.equal(undefined);
      expect(g2).to.not.equal(g1);
      expect(analysis.advicesOfGroup(g2!)!.length).to.equal(2);
      expect(mainResult).to.equal(120);
    });

    it('advices registered after the last deploy never run', async () => {
      let calls = 0;
      let notDeployed = 0;
      analysis.before(factorial, () => calls++);
      await analysis.deploy();
      const id = analysis.before(mul, () => notDeployed++);
      await analysis.run();
      expect(calls).to.equal(5);
      expect(notDeployed).to.equal(0);
      expect(analysis.groupOf(id)).to.equal(undefined);
    });

    it('a newly deployed advice on an already hooked instruction runs alongside', async () => {
      let first = 0;
      let second = 0;
      analysis.before(factorial, async () => {
        first++;
        if (first === 3) {
          analysis.before(factorial, () => second++);
          await analysis.deploy();
        }
      });
      await analysis.deploy();
      await analysis.run();
      expect(first).to.equal(5);
      expect(second).to.equal(2);
    });

    it('deploying a mutating advice at runtime pauses the VM and resumes it', async () => {
      let calls = 0;
      analysis.beforeMut(
        factorial,
        pausing(async () => {
          calls++;
          if (calls === 1) {
            // fac(4) is replaced by fac(2): 5 * 2 = 10
            const id = analysis.beforeMut(
              factorial,
              async (_f: WASMFunction, args: WritableWasmValue[]) => {
                args[0].value = 2;
                await analysis.removeAdvice(id);
                return args;
              },
            );
            await analysis.deploy();
          }
        }),
      );
      observeMainResult();
      await analysis.deploy();
      await analysis.run();
      expect(calls).to.equal(3);
      expect(mainResult).to.equal(10);
    });

    it('advices can be deployed again after removing a group', async () => {
      let a = 0;
      let b = 0;
      analysis.before(mul, () => a++);
      const g1 = await analysis.deploy();
      expect(await analysis.removeGroup(g1)).to.equal(true);
      analysis.before(mul, () => b++);
      await analysis.deploy();
      await analysis.run();
      expect(a).to.equal(0);
      expect(b).to.equal(4);
    });
  });

  describe('around', function () {
    // replaces `i32.mul` with an addition
    const addInstead = (_i: WasmInstruction, args: WritableWasmValue[]) =>
      i32(Number(args[0].value) + Number(args[1].value));

    it('without removal all multiplications are replaced', async () => {
      analysis.around(mul, addInstead);
      observeMainResult();
      await analysis.deploy();
      await analysis.run();
      // 2+1=3, 3+3=6, 4+6=10, 5+10=15
      expect(mainResult).to.equal(15);
    });

    it('an around advice can remove itself, the original instruction is restored', async () => {
      let calls = 0;
      const id = analysis.around(
        mul,
        async (i: WasmInstruction, args: WritableWasmValue[]) => {
          calls++;
          await analysis.removeAdvice(id);
          return addInstead(i, args);
        },
      );
      observeMainResult();
      await analysis.deploy();
      await analysis.run();
      // 2+1=3, then multiplications: 3*3=9, 4*9=36, 5*36=180
      expect(calls).to.equal(1);
      expect(installed(HookOnWasmAddrMoment.HookAround, mul)).to.equal(false);
      expect(mainResult).to.equal(180);
    });

    it('removing one of two around advices keeps the other one', async () => {
      let multiplies = 0;
      let adds = 0;
      // the last returned value wins
      analysis.around(mul, (_i: WasmInstruction, args: WritableWasmValue[]) => {
        multiplies++;
        return i32(Number(args[0].value) * Number(args[1].value));
      });
      const addId = analysis.around(
        mul,
        async (i: WasmInstruction, args: WritableWasmValue[]) => {
          adds++;
          await analysis.removeAdvice(addId);
          return addInstead(i, args);
        },
      );
      observeMainResult();
      await analysis.deploy();
      await analysis.run();
      expect(multiplies).to.equal(4);
      expect(adds).to.equal(1);
      expect(installed(HookOnWasmAddrMoment.HookAround, mul)).to.equal(true);
      expect(mainResult).to.equal(180);
    });

    it('an around advice removed from a before advice no longer replaces', async () => {
      let mulsSeen = 0;
      const aroundId = analysis.around(mul, addInstead);
      analysis.before(mul, async () => {
        mulsSeen++;
        if (mulsSeen === 2) await analysis.removeAdvice(aroundId);
      });
      observeMainResult();
      await analysis.deploy();
      await analysis.run();
      // 2+1=3, then 3*3=9, 4*9=36, 5*36=180
      expect(mulsSeen).to.equal(4);
      expect(mainResult).to.equal(180);
    });

    it('an around advice can be deployed at runtime', async () => {
      let calls = 0;
      // mutating such that the VM is paused while deploying
      analysis.beforeMut(
        factorial,
        async (_f: WASMFunction, args: WritableWasmValue[]) => {
          calls++;
          if (calls === 1) {
            analysis.around(mul, addInstead);
            await analysis.deploy();
          }
          return args;
        },
      );
      observeMainResult();
      await analysis.deploy();
      await analysis.run();
      expect(mainResult).to.equal(15);
    });

    it('an around on a function can be removed by group', async () => {
      // fac(n) for n <= 3 returns 1
      let replaced = 0;
      analysis.around(
        factorial,
        (_f: WASMFunction, args: WritableWasmValue[]) => {
          replaced++;
          return i32(Number(args[0].value) <= 3 ? 1 : 0);
        },
      );
      const g = await analysis.deploy();
      let calls = 0;
      analysis.before(factorial, async () => {
        calls++;
        // remove the around before it gets to run on fac(5)
        if (calls === 1) await analysis.removeGroup(g);
      });
      observeMainResult();
      await analysis.deploy();
      await analysis.run();
      expect(replaced).to.equal(0);
      expect(calls).to.equal(5);
      expect(
        installed(HookOnWasmAddrMoment.HookAround, factorial.body[0]),
      ).to.equal(false);
      expect(mainResult).to.equal(120);
    });
  });
});
