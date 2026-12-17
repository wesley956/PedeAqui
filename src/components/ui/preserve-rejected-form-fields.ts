export function preserveRejectedFormFields(form: HTMLFormElement | null) {
  if (!form) return;

  function preserveFields(event: Event) {
    if (event.currentTarget instanceof HTMLFormElement && event.currentTarget.dataset.formRejected === "true") {
      event.preventDefault();
    }
  }

  // React resets uncontrolled fields after the form action resolves, including
  // when the server returns a validation error. A native listener can cancel it.
  form.addEventListener("reset", preserveFields);
  return () => form.removeEventListener("reset", preserveFields);
}
