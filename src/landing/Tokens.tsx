import { Fragment } from "react";

export type ShowcaseToken = readonly [cls: string, text: string];
export type ShowcaseLine = readonly [n: number, tokens: readonly ShowcaseToken[]];

export function ShowcaseTokens(props: { readonly tokens: readonly ShowcaseToken[] }) {
  return (
    <>
      {props.tokens.map((token, index) =>
        token[0] ? (
          <span key={index} className={token[0]}>
            {token[1]}
          </span>
        ) : (
          <Fragment key={index}>{token[1]}</Fragment>
        ),
      )}
    </>
  );
}
