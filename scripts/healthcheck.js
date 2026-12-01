const http = require('node:http');
const headers = process.env.APP_ORIGIN ? {Host:new URL(process.env.APP_ORIGIN).host} : {};
const request = http.get({host:'127.0.0.1',port:Number(process.env.PORT||3000),path:'/assets/styles.css',headers,timeout:5000},response=>{
  response.resume(); response.on('end',()=>{process.exitCode=response.statusCode===200?0:1;});
});
request.on('timeout',()=>request.destroy(new Error('Health check timed out')));
request.on('error',()=>{process.exitCode=1;});
