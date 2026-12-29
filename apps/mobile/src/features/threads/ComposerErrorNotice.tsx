import { useGT } from "gt-react-native";
import { View } from "react-native";
import { Notice } from "../../components/ui/Notice";

export function ComposerErrorNotice(props: {
  readonly message: string;
  readonly action?: { readonly label: string; readonly onPress: () => void };
  readonly onDismiss: () => void;
}) {
  const gt = useGT();
  return (
    <View className="px-4 pb-3">
      <Notice
        message={props.message}
        icon="exclamationmark.circle"
        iconTone="danger"
        floating
        {...(props.action ? { action: props.action } : {})}
        onDismiss={props.onDismiss}
        dismissLabel={gt("Dismiss error")}
      />
    </View>
  );
}
