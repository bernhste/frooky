import type { UserScriptMessage } from "../shared/userScript";
import { runUserScript } from "../shared/userScript";
import { androidPlatform } from "./platform";

describe("runUserScript() with the Java bridge", () => {
  it("lets a script use the classes of another class loader with Java.ClassFactory.get()", async () => {
    const source = `
      Java.perform(() => {
        const factory = Java.ClassFactory.get(Java.use("java.lang.ClassLoader").getSystemClassLoader());
        console.log(factory.use("java.lang.Integer").MAX_VALUE.value, factory instanceof Java.ClassFactory);
      });
    `;
    const posted: UserScriptMessage[] = [];

    runUserScript("script.js", source, await androidPlatform.userScriptGlobals(source), (message) => posted.push(message));

    expect(posted.map((message) => "text" in message && message.text)).toEqual(["2147483647 true"]);
  });
});
