#pragma once

#include <react/renderer/components/ZxczSourceTextSpec/EventEmitters.h>
#include <react/renderer/components/ZxczSourceTextSpec/Props.h>
#include <react/renderer/components/ZxczSourceTextSpec/States.h>
#include <react/renderer/components/view/ConcreteViewShadowNode.h>

namespace facebook::react {
extern const char ZxczSourceTextRunComponentName[];

using ZxczSourceTextRunShadowNode =
    ConcreteViewShadowNode<ZxczSourceTextRunComponentName, ZxczSourceTextRunProps,
                           ZxczSourceTextRunEventEmitter, ZxczSourceTextRunState>;
} // namespace facebook::react
