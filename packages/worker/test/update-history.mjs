import { execFileSync } from 'node:child_process';

export const RC1_COMMIT='ff8da1c';
export function findHistory(candidates, commit=RC1_COMMIT) {
  return candidates.filter(Boolean).find(source=>{
    try {
      execFileSync('git',['-C',source,'cat-file','-e',`${commit}^{commit}`],{stdio:'ignore',timeout:10_000});
      return true;
    } catch(error) {
      // Missing git, a timeout or a signal is an infrastructure failure, never
      // evidence that the historical object is absent.
      if(error.status!==128 && error.status!==1) throw error;
      return false;
    }
  });
}
