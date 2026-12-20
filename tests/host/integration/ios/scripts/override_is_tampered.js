const isTampered = ObjC.classes.MastgSelfCheck["- isTampered"];
isTampered.implementation = ObjC.implement(isTampered, () => 0);
