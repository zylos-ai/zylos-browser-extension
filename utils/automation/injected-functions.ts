import clickCopySource from './injected/click-copy.js?raw';
import domActionSource from './injected/dom-action.js?raw';
import sensitiveFieldSource from './injected/sensitive-field.js?raw';

// CDP evaluates each declaration separately in the target element's context.
function withSensitiveFieldClassifier(source: string) {
  return `function (...args) {
    ${sensitiveFieldSource}
    return (${source}).apply(this, args);
  }`;
}

export const clickCopy = withSensitiveFieldClassifier(clickCopySource);
export const domAction = withSensitiveFieldClassifier(domActionSource);
