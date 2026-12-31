#pragma once

#include "ZxczSourceTextRunShadowNode.h"

#include <react/renderer/componentregistry/ComponentDescriptorProviderRegistry.h>
#include <react/renderer/core/ConcreteComponentDescriptor.h>

namespace facebook::react {
using ZxczSourceTextRunComponentDescriptor =
    ConcreteComponentDescriptor<ZxczSourceTextRunShadowNode>;

void ZxczSourceTextRunSpec_registerComponentDescriptorsFromCodegen(
    std::shared_ptr<const ComponentDescriptorProviderRegistry> registry);
} // namespace facebook::react
