import { defineComponent, h, ref } from 'vue'

export const LodestarComposer = defineComponent({
  name: 'LodestarComposer',
  props: {
    disabled: { type: Boolean, default: false },
    loading: { type: Boolean, default: false },
    placeholder: { type: String, default: '描述你要完成的业务任务' },
    label: { type: String, default: '业务任务' },
  },
  emits: ['submit'],
  setup(props, { emit }) {
    const text = ref('')
    const submit = (): void => {
      const value = text.value.trim()
      if (value.length === 0 || props.disabled || props.loading) return
      emit('submit', value)
      text.value = ''
    }

    return () =>
      h(
        'form',
        {
          class: 'lodestar-composer',
          onSubmit: (event: Event) => {
            event.preventDefault()
            submit()
          },
        },
        [
          h('textarea', {
            class: 'lodestar-composer-input',
            value: text.value,
            placeholder: props.placeholder,
            'aria-label': props.label,
            disabled: props.disabled || props.loading,
            onInput: (event: Event) => {
              text.value = (event.target as HTMLTextAreaElement).value
            },
            onKeydown: (event: KeyboardEvent) => {
              if (event.isComposing || event.keyCode === 229) return
              if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
                event.preventDefault()
                submit()
              }
            },
          }),
          h(
            'button',
            {
              class: 'lodestar-composer-submit',
              type: 'submit',
              disabled: props.disabled || props.loading || text.value.trim().length === 0,
            },
            props.loading ? '发送中' : '发送'
          ),
        ]
      )
  },
})
