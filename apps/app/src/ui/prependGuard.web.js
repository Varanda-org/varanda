// react-native-web 0.21's FlatList drops maintainVisibleContentPosition, and
// WebAnchor keeps the row when an older page lands (./prependGuard.native.js).
export function keepRowThroughPrepends () {}
