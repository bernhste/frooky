import type { UserScriptMessage } from "../shared/userScript";
import { runUserScript } from "../shared/userScript";
import { iosPlatform } from "./platform";

async function outputOf(source: string): Promise<string[]> {
  const posted: UserScriptMessage[] = [];
  runUserScript("script.js", source, await iosPlatform.userScriptGlobals(source), (message) => posted.push(message));
  return posted.map((message) => ("text" in message ? message.text : ""));
}

describe("runUserScript() with the iOS bridges", () => {
  it("gives a script every property of ObjC and Swift", async () => {
    const output = await outputOf(`
      for (const bridge of [ObjC, Swift]) {
        for (const name of Reflect.ownKeys(bridge)) void bridge[name];
      }
      console.log("read");
    `);

    expect(output).toEqual(["read"]);
  });

  it("lets a script wrap a pointer in ObjC.Object and register a class", async () => {
    const output = await outputOf(`
      const text = ObjC.classes.NSString.stringWithUTF8String_(Memory.allocUtf8String("frooky"));
      const wrapped = new ObjC.Object(text.handle);
      console.log(wrapped, wrapped instanceof ObjC.Object);
      const Answer = ObjC.classes.FrookyUserScriptTest ?? ObjC.registerClass({
        name: "FrookyUserScriptTest",
        methods: { "- answer": { retType: "int", argTypes: [], implementation: () => 42 } },
      });
      console.log(Answer.alloc().init().answer());
    `);

    expect(output).toEqual(["frooky true", "42"]);
  });
});
