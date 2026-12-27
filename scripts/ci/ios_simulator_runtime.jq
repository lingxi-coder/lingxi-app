# On the hosted image the 27.1 runtime only supports iPhone Duo. Keep the
# portrait phone on the newest available minor version within the SDK.
def version: split(".") | map(tonumber);
($sdk | version | .[0:2]) as $sdkVersion
| [.runtimes[]
   | select(.isAvailable and (.identifier | startswith("com.apple.CoreSimulator.SimRuntime.iOS-")))
   | select(any(.supportedDeviceTypes[]; .identifier == $model))
   | select((.version | version | .[0:2]) <= $sdkVersion)]
| max_by(.version | version).identifier // error("No installed runtime supports \($model) for SDK \($sdk)")
