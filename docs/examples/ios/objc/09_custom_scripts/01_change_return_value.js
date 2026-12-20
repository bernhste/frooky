// Makes -[MastgObjcTest receiveBool:] of tests/target-apps/ios/value-passing return NO, as a script that bypasses
// a check would. Load it with 01_change_return_value.yaml, see there.
const method = ObjC.classes.MastgObjcTest["- receiveBool:"];
method.implementation = ObjC.implement(method, () => 0);
console.log("-[MastgObjcTest receiveBool:] now returns NO");
