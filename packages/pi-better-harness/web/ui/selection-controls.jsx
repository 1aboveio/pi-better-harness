// shadcn/ui Base UI component composition, adapted to the console's CSS tokens.
import { Button as ButtonPrimitive } from "@base-ui/react/button";
import { Checkbox as CheckboxPrimitive } from "@base-ui/react/checkbox";
import { Collapsible } from "@base-ui/react/collapsible";
import { Input as InputPrimitive } from "@base-ui/react/input";
import { Radio } from "@base-ui/react/radio";
import { RadioGroup as RadioGroupPrimitive } from "@base-ui/react/radio-group";
import { Tooltip } from "@base-ui/react/tooltip";
import { Check } from "lucide-react";

export { Collapsible, Tooltip };
export const Button = ({ variant = "outline", ...props }) => <ButtonPrimitive type="button" data-slot="button" data-variant={variant} {...props} />;
export const Input = props => <InputPrimitive data-slot="input" {...props} />;
export const Table = props => <table data-slot="table" {...props} />;
export const RadioGroup = props => <RadioGroupPrimitive data-slot="radio-group" {...props} />;
export const RadioGroupItem = props => <Radio.Root data-slot="radio-group-item" {...props}>
  <Radio.Indicator data-slot="radio-group-indicator" />
</Radio.Root>;
export const Checkbox = props => <CheckboxPrimitive.Root data-slot="checkbox" {...props}>
  <CheckboxPrimitive.Indicator data-slot="checkbox-indicator"><Check aria-hidden="true" /></CheckboxPrimitive.Indicator>
</CheckboxPrimitive.Root>;
export const Field = props => <div data-slot="field" {...props} />;
export const FieldLabel = props => <label data-slot="field-label" {...props} />;
export const Badge = props => <span data-slot="badge" {...props} />;
export const Alert = props => <p role="alert" data-slot="alert" {...props} />;
export const Empty = props => <div data-slot="empty" {...props} />;
