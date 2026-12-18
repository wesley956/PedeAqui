import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { ConfirmSubmitButton } from "@/components/ui/confirm-submit-button";

it("renders a confirmation trigger that cannot submit the form before the client is ready", () => {
  const markup = renderToStaticMarkup(
    <form>
      <ConfirmSubmitButton confirmation="Confirme o fechamento do turno.">Fechar turno</ConfirmSubmitButton>
    </form>,
  );
  const trigger = markup.match(/<button\b[^>]*>Fechar turno<\/button>/)?.[0];
  expect(trigger).toContain('type="button"');
  expect(trigger).toContain('disabled=""');
});
