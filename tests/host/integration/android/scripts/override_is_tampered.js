Java.perform(() => {
  Java.use("org.owasp.mastestapp.SelfCheck").isTampered.implementation = () => false;
});
